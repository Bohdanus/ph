import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { carveSeams, enlargeSeams, type SeamImage } from '../seam-carving.ts';
import { corpus, scaleBothWays, line, subject, warm } from './seam-carving.corpus.ts';

function pixel({ width, data }: SeamImage, x: number, y: number) {
  const offset = (y * width + x) * 4;
  return Array.from(data.subarray(offset, offset + 4));
}

function countColor(image: SeamImage, color: readonly number[]) {
  let total = 0;
  for (let i = 0; i < image.data.length; i += 4) {
    if (color.every((v, k) => image.data[i + k] === v)) total++;
  }
  return total;
}

function scale(name: keyof typeof corpus) {
  const { source, count, options } = corpus[name];
  const { image: smaller, order } = carveSeams(source, count, { ...options, recordOrder: true });
  const larger = enlargeSeams(source, count, options);
  expect([smaller.width, smaller.height, larger.width, larger.height]).toEqual([32 - count, 16, 32 + count, 16]);
  return { smaller, larger, order: order! };
}

// CPU observations only. These pin trade-offs for comparison, not Photoshop behavior.
describe('Content-Aware Scale numerical corpus (PEWORK-1380)', () => {
  it('pins the source bytes and protection controls used for native captures', () => {
    const hash = createHash('sha256');
    for (const [name, { source, options, count }] of Object.entries(corpus)) {
      hash.update(JSON.stringify([name, source.width, source.height, count, 'protectWeight' in options]));
      hash.update(source.data);
      if ('protect' in options) hash.update(options.protect);
    }
    expect(hash.digest('hex')).toBe('92ebc89183e71a6fe587328857b159951dd2f0c7fe9b60ba0532e2e1f4b88b40');
  });

  it('peels the left markers and the whole subject before bending the straight line', () => {
    const { smaller, larger } = scale('bare');
    expect(countColor(smaller, [255, 0, 0, 255])).toBe(0);
    expect(countColor(smaller, [0, 0, 255, 255])).toBe(7);
    expect(countColor(smaller, subject)).toBe(0);
    expect(countColor(larger, subject)).toBe(80);
    for (let y = 0; y < 16; y++) {
      expect(pixel(smaller, 6, y)).toEqual(line);
      expect(pixel(larger, 22, y)).toEqual(line);
    }
  });

  it('preserves the protected rectangle at both sizes but sacrifices the unprotected line', () => {
    const { smaller, larger } = scale('island');
    for (const [image, left] of [
      [smaller, 0],
      [larger, 4],
    ] as const) {
      expect(countColor(image, subject)).toBe(48);
      for (let y = 4; y < 12; y++) for (let x = left; x < left + 6; x++) expect(pixel(image, x, y)).toEqual(subject);
    }
    expect(countColor(smaller, line)).toBe(0);
    expect(countColor(larger, line)).toBe(16);
  });

  it('crosses an unavoidable protected row once per seam, with no change to the result', () => {
    const { order, smaller, larger } = scale('barrier');
    const crossed = Array.from(order).filter((rank, i) => rank < 8 && corpus.barrier.options.protect[i] === 255);
    expect(crossed).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    const bare = scale('bare');
    expect(smaller.data).toEqual(bare.smaller.data);
    expect(larger.data).toEqual(bare.larger.data);
  });

  it.each(['free', 'soft', 'below', 'above', 'hard'] as const)(
    'compares the %s mask sample with a high-contrast detour',
    (name) => {
      const { order, smaller, larger } = scale(name);
      // Removing green joins grey to grey. Removing yellow joins black to white on all 16 rows.
      // The crossover is 16 * 195075 * 255 / (16 * 520200 + 1), between 95 and 96.
      const detour = name === 'above' || name === 'hard';
      for (let y = 0; y < 16; y++) {
        expect(order[y * 32 + (detour ? 18 : 1)]).toBe(0);
        expect(pixel(smaller, detour ? 1 : 17, y)).toEqual(detour ? subject : line);
        expect(pixel(larger, detour ? 19 : 2, y)).toEqual(detour ? [128, 128, 128, 255] : [96, 96, 96, 255]);
      }
      expect(countColor(smaller, detour ? line : subject)).toBe(0);
    }
  );

  it('protects the same pigment in a schematic face and in plain swatches', () => {
    const { smaller, larger } = scale('skin');
    expect(countColor(scale('face').smaller, warm)).toBe(24);
    expect(countColor(smaller, warm)).toBe(98);
    expect(countColor(larger, warm)).toBe(104);
    for (const y of [0, 10]) for (let x = 0; x < 6; x++) expect(pixel(smaller, x, y)).toEqual(warm);
    expect(countColor(smaller, [0, 0, 0, 255])).toBe(4);
  });

  it('changes the gap between swatches with axis order despite identical color counts', () => {
    const { widthFirst: wh, heightFirst: hw } = scaleBothWays();
    for (const image of [wh, hw]) {
      expect([image.width, image.height, countColor(image, warm)]).toEqual([24, 12, 98]);
    }
    const changed: number[] = [];
    for (let y = 0; y < 12; y++)
      for (let x = 0; x < 24; x++) {
        if (pixel(wh, x, y).some((v, k) => v !== hw.data[(y * 24 + x) * 4 + k])) changed.push(y * 24 + x);
      }
    expect(changed).toEqual(Array.from({ length: 6 }, (_, y) => [y * 24 + 6, y * 24 + 11]).flat());
    expect(pixel(wh, 6, 0)).toEqual(warm);
    expect(pixel(hw, 6, 0)).toEqual([96, 96, 96, 255]);
  });

  it('chooses the same lower-cost interior join when only hidden RGB changes', () => {
    const red = scale('innerRed');
    const blue = scale('innerBlue');
    expect(red.order).toEqual(blue.order);
    for (const result of [red, blue]) {
      for (let y = 0; y < 16; y++) {
        expect(result.order[y * 32 + 18]).toBe(0);
        expect(pixel(result.smaller, 2, y)).toEqual(subject);
        expect(pixel(result.larger, 19, y)).toEqual([72, 72, 72, 255]);
      }
    }
  });

  it('keeps hidden RGB out of visible samples in both directions', () => {
    const red = scale('red');
    const blue = scale('blue');
    expect(red.order).toEqual(blue.order);
    for (const key of ['smaller', 'larger'] as const) {
      const a = red[key].data;
      const b = blue[key].data;
      expect(a).not.toEqual(b);
      for (let i = 0; i < a.length; i += 4) {
        expect(a[i + 3]).toBe(b[i + 3]);
        if (a[i + 3]) expect(a.subarray(i, i + 3)).toEqual(b.subarray(i, i + 3));
      }
    }
    expect(pixel(red.larger, 1, 0)).toEqual([96, 96, 96, 128]);
    expect(pixel(red.smaller, 1, 0)).toEqual([0, 255, 0, 128]);
  });
});
