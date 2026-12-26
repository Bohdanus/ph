import { describe, expect, it } from 'vitest';
import type { Layer } from '../../../../contexts/layer-types.ts';
import { migrateFlatLayers } from '../migrate.ts';

const layerFields = {
  id: 'identity',
  name: 'editable',
  isBedrock: 'editable',
  tmpCanvas: 'runtime',
  bitmap: 'runtime',
  visible: 'render',
  opacity: 'render',
  fillOpacity: 'render',
  locked: 'editable',
  blendMode: 'render',
  order: 'render',
  pos: 'editable',
  presentationBounds: 'derived',
  source: 'editable',
  operations: 'editable',
  lastHistoryId: 'history',
} satisfies Record<keyof Layer, 'identity' | 'editable' | 'runtime' | 'render' | 'derived' | 'history'>;

const layer = (): Layer => ({
  id: 'layer',
  name: 'Original',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 0.8,
  fillOpacity: 0.5,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 2, y: 3, width: 1, height: 1 },
  presentationBounds: null,
  operations: [],
  lastHistoryId: 'history-1',
});

describe('editable metadata in a render projection', () => {
  it('preserves editable records while projecting identical render fields', () => {
    const original = layer();
    expect(Object.keys(original).every((key) => Object.hasOwn(layerFields, key))).toBe(true);
    const protectedLayer: Layer = {
      ...layer(),
      name: 'Protected',
      isBedrock: true,
      locked: true,
      lastHistoryId: 'history-2',
    };
    const before = structuredClone([original, protectedLayer]);
    const options = { contentOf: () => ({ revision: 4, width: 1, height: 1 }) };
    const first = migrateFlatLayers({ layer: original }, options);
    const second = migrateFlatLayers({ layer: protectedLayer }, options);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('Expected valid projections');
    expect(first.value.document).toEqual(second.value.document);
    expect([original, protectedLayer]).toEqual(before);
    expect(protectedLayer).toMatchObject({
      name: 'Protected',
      locked: true,
      isBedrock: true,
      lastHistoryId: 'history-2',
    });
  });
});
