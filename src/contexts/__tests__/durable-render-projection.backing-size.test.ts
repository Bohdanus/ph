// PEWORK-1308: a durable picture at the layer's size must not stand in for a layer that holds more pixels than that,
// because the next raster edit would be made on the picture. A resize and a high-density tool raster both do.
import { describe, expect, it } from 'vitest';

import { durableLayerPresentationMismatch } from '../durable-render-projection.ts';
import type { Layer } from '../layer-types.ts';

const pos = { x: 5, y: 2, width: 4, height: 3 };
const metadata = {
  id: 'a',
  name: 'A',
  isBedrock: false,
  visible: true,
  opacity: 1,
  fillOpacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos,
};
const replayed = {
  snapshot: { ...metadata, source: { kind: 'raster' } },
  operations: [],
} as unknown as Parameters<typeof durableLayerPresentationMismatch>[0];
const holding = (field: 'bitmap' | 'tmpCanvas', width: number, height: number) =>
  ({ ...metadata, operations: [], bitmap: null, tmpCanvas: null, [field]: { width, height } }) as unknown as Layer;

describe('durable presentation of a layer that holds more pixels than its size', () => {
  it.each([
    ['bitmap', 8, 6],
    ['bitmap', 4, 4],
    ['tmpCanvas', 8, 6],
  ] as const)('refuses: %s of %i by %i for a 4 by 3 layer', (field, width, height) => {
    expect(durableLayerPresentationMismatch(replayed, holding(field, width, height), pos)).toBe(
      'the layer holds more pixels than its durable picture'
    );
  });

  it.each([
    [4, 3],
    [2, 2],
  ])('does not refuse a raster of %i by %i for that reason', (width, height) => {
    expect(durableLayerPresentationMismatch(replayed, holding('bitmap', width, height), pos)).not.toBe(
      'the layer holds more pixels than its durable picture'
    );
  });
});
