import { describe, expect, it, vi } from 'vitest';

import type { StudioImage8 } from '../../util/studio-filters.ts';
import { createStudioFilterJob, planStudioGrid, studioFilterWhole, type StudioFilterSpec } from '../studio-bands.ts';

/**
 * PEWORK-248: what the splitter hands the util, call by call. The bytes of a banded run are proven
 * equal to the whole-raster call in `studio-bands.test.ts`; that is blind to a mask that lets the
 * util filter apron pixels too (their results are thrown away, so the bytes do not change, but the
 * work does: for a one-row unit at radius 100 the apron is a hundred times the unit). So this file
 * records every call the util receives and checks the mask's exact shape, with the mask and pad
 * buffers reused across units of different sizes in either direction.
 */

type Call = Readonly<{ width: number; height: number; mask: Uint8Array }>;
const calls = vi.hoisted((): Call[] => []);

vi.mock('../../util/studio-filters.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/studio-filters.ts')>();
  type Options = { mask?: Uint8Array | Uint8ClampedArray };
  const record =
    <T extends (image: StudioImage8, options: never) => StudioImage8>(fn: T) =>
    (image: StudioImage8, options: Options) => {
      // The mask is a view of a buffer the next unit rewrites: take its bytes now.
      calls.push({ width: image.width, height: image.height, mask: Uint8Array.from(options.mask ?? []) });
      return (fn as unknown as (i: StudioImage8, o: Options) => StudioImage8)(image, options);
    };
  return {
    ...actual,
    medianFilter: record(actual.medianFilter),
    surfaceBlur: record(actual.surfaceBlur),
    dustAndScratches: record(actual.dustAndScratches),
  };
});

const image = (width: number, height: number): StudioImage8 => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 37 + (i >> 3) * 11) & 255;
  for (let i = 0; i < width * height; i++) data[i * 4 + 3] = 255;
  return { width, height, data };
};

const SPECS: readonly [string, StudioFilterSpec][] = [
  ['median', { kind: 'median', radius: 2 }],
  ['surface blur', { kind: 'surface-blur', radius: 3, threshold: 40 }],
  ['dust and scratches', { kind: 'dust-and-scratches', radius: 2, threshold: 10 }],
];

describe.each(SPECS)('the mask handed to the util for %s', (_name, spec) => {
  const width = 7;
  const height = 5;
  const unitWidth = 3;
  const unitHeight = 2;
  const grid = planStudioGrid(width, height, unitWidth, unitHeight);
  const apron = spec.radius;

  /** Unit order: forwards (large units then small ones) and backwards (small then large). */
  const orders: readonly [string, number[]][] = [
    ['forwards', Array.from({ length: grid.count }, (_, index) => index)],
    ['backwards', Array.from({ length: grid.count }, (_, index) => grid.count - 1 - index)],
  ];

  it.each(orders)('is 255 over exactly the unit and 0 over the apron, units run %s', (_label, order) => {
    calls.length = 0;
    const source = image(width, height);
    const job = createStudioFilterJob(source, spec, { unitWidth, unitHeight });
    expect(job.unitCount).toBe(grid.count);
    for (const index of order) job.runUnit(index);

    expect(calls).toHaveLength(grid.count);
    order.forEach((index, call) => {
      const unit = grid.rect(index);
      const unitW = unit.x1 - unit.x0;
      const unitH = unit.y1 - unit.y0;
      const seen = calls[call]!;
      expect(seen.width, `unit ${index} width`).toBe(unitW + 2 * apron);
      expect(seen.height, `unit ${index} height`).toBe(unitH + 2 * apron);
      expect(seen.mask.length, `unit ${index} mask length`).toBe(seen.width * seen.height);
      for (let y = 0; y < seen.height; y++) {
        for (let x = 0; x < seen.width; x++) {
          const inside = x >= apron && x < apron + unitW && y >= apron && y < apron + unitH;
          expect(seen.mask[y * seen.width + x], `unit ${index} at ${x},${y}`).toBe(inside ? 255 : 0);
        }
      }
    });
    // And the bytes are still the whole call's.
    expect(job.result()).toEqual(studioFilterWhole(source, spec).data);
  });
});
