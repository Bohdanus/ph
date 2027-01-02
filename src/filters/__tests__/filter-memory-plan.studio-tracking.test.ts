/**
 * PEWORK-2395: a sliced studio filter job holds one byte for each of its units, and the memory plan counts
 * them. The expected figure is the real job's own unit count.
 */
import { describe, expect, it } from 'vitest';

import { planFilterPeak } from '../filter-memory-plan.ts';
import { FILTER_REGISTRY, getFilterDefinition, type RegisteredFilterType } from '../filter-registry.ts';
import { studioUnitTrackingBytes } from '../studio-bands.ts';

const STUDIO = ['noise.median', 'blur.surface', 'noise.dust-and-scratches'] as const;

const defaults = (type: RegisteredFilterType) =>
  Object.fromEntries(FILTER_REGISTRY[type].params.map((schema) => [schema.key, schema.default]));

function tracking(type: RegisteredFilterType, params: Record<string, unknown>, width: number, height: number) {
  const plan = planFilterPeak({ type, params, width, height, hasSelection: false, stackLength: 1 });
  if (!plan.ok) throw new Error(plan.reason);
  return { bytes: plan.items.find((item) => item.label === 'sliced job unit tracking')!.bytes, plan };
}

function jobUnits(type: RegisteredFilterType, params: Record<string, unknown>, width: number, height: number) {
  const definition = getFilterDefinition(type);
  const job = definition.algorithms[definition.algo]!.sliced!.plan(
    { data: new Uint8ClampedArray(width * height * 4), width, height },
    params as never,
    'clamp'
  );
  const units = job.unitCount;
  job.dispose();
  return units;
}

describe.each(STUDIO)('the unit tracking planned for %s', (type) => {
  const radius = FILTER_REGISTRY[type].params.find((schema) => schema.key === 'radius')!;

  it.each([
    ['one pixel', 1, 1],
    ['an odd raster', 37, 23],
    ['a tall one', 3, 401],
    ['a wide one', 900, 5],
  ])('is one byte per unit of the real job over %s', (_, width, height) => {
    for (const value of [radius.default, radius.max]) {
      const params = { ...defaults(type), radius: value };

      expect(tracking(type, params, width, height).bytes).toBe(jobUnits(type, params, width, height));
    }
  });
});

// The planner refuses these parameters, as the dialog does not offer them; the job accepts them and runs no unit.
it.each([
  ['a Median radius of zero', 'noise.median', { kind: 'median', radius: 0 }, { radius: 0 }],
  [
    'a Surface Blur threshold of zero',
    'blur.surface',
    { kind: 'surface-blur', radius: 5, threshold: 0 },
    { radius: 5, threshold: 0 },
  ],
] as const)('counts no unit for %s', (_, type, spec, params) => {
  expect(jobUnits(type, params, 37, 23)).toBe(0);
  expect(studioUnitTrackingBytes(spec, 37, 23)).toBe(0);
});

// Units of 14 pixels in one row at the largest Surface Blur radius; no raster of this size is allocated.
it.each([
  [4000, 3000, 858_000],
  [6250, 4000, 1_788_000],
  [10_000, 2500, 1_787_500],
])('counts the units of a %i x %i Surface Blur at radius 64', (width, height, bytes) => {
  const params = { ...defaults('blur.surface'), radius: 64 };

  const planned = tracking('blur.surface', params, width, height);

  expect(planned.bytes).toBe(bytes);
  const without = planned.plan.items
    .filter((item) => item.domain === 'cpu' && item.label !== 'sliced job unit tracking')
    .reduce((total, item) => total + item.bytes, 0);
  expect(planned.plan.cpuBytes).toBe(without + bytes);
});
