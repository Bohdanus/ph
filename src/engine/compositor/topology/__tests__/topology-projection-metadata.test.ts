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

it('produces identical render projections despite distinct editable provenance and operations', () => {
  const pos = { x: 2, y: 3, width: 1, height: 1 };
  const makeBaked = (color: string, e: number): Layer => ({
    ...layer(),
    presentationBounds: pos,
    source: { kind: 'blank', color, opacity: 1, pos },
    operations: [{ id: 'transform', enabled: true, kind: 'affine-transform', transform: { a: 1, b: 0, c: 0, d: 1, e, f: 0 } }],
  });
  const a = makeBaked('#000000', 1);
  const b = makeBaked('#ffffff', 2);
  const options = { contentOf: () => ({ revision: 4, width: 1, height: 1 }) };
  const first = migrateFlatLayers({ layer: a }, options);
  const second = migrateFlatLayers({ layer: b }, options);
  if (!first.ok || !second.ok) throw new Error('Expected valid baked projections');
  expect(first.value.document).toEqual(second.value.document);
  expect(a.source).toMatchObject({ color: '#000000' });
  expect(b.operations[0]).toMatchObject({ transform: { e: 2 } });

  const opacity = migrateFlatLayers({ layer: { ...a, opacity: 0.25 } }, options);
  if (!opacity.ok) throw new Error('Expected valid opacity change');
  expect(opacity.value.document.nodes[0]).toMatchObject({ opacity: 0.25 });

  const unbaked = migrateFlatLayers({ layer: { ...a, presentationBounds: null } }, options);
  expect(!unbaked.ok && unbaked.refusals.map(({ code }) => code)).toContain('unsupported-structure');
});
