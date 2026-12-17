import { describe, expect, it } from 'vitest';
import { LAYER_BLEND_MODES } from '../../../../contexts/layer-types.ts';
import { evaluateTopology, pinTopologySnapshot, type ContentRaster } from '../evaluate.ts';
import { migrateFlatLayers, type FlatLayerLike } from '../migrate.ts';
import { TOPOLOGY_BLEND_MODES } from '../types.ts';
import { flatOracle, noise, prng, solid } from './fixtures.ts';

const flat = (id: string, overrides: Partial<FlatLayerLike> = {}): FlatLayerLike => ({
  id,
  visible: true,
  opacity: 1,
  fillOpacity: 1,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0 },
  ...overrides,
});

const revisionOne = { contentRevisionOf: () => 1 };

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

describe('flat layer migration', () => {
  it('records the same blend-mode vocabulary as the legacy layer model', () => {
    expect([...TOPOLOGY_BLEND_MODES]).toEqual(LAYER_BLEND_MODES.map((mode) => mode.value));
  });

  it('maps every layer to a root leaf with identical z-order and attributes', () => {
    const layers = {
      top: flat('top', { order: 30, opacity: 0.25, fillOpacity: 0.5, pos: { x: -4, y: 9 } }),
      bottom: flat('bottom', { order: -2, visible: false, blendMode: 'multiply' }),
      middle: flat('middle', { order: 7, fillOpacity: undefined }),
    };
    const result = migrateFlatLayers(layers, { contentRevisionOf: (id) => id.length });
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    const topology = result.value;

    expect(topology.roots).toEqual(['bottom', 'middle', 'top']);
    expect(topology.nodesById.top).toEqual({
      id: 'top',
      kind: 'leaf',
      parentId: null,
      order: 2,
      visible: true,
      opacity: 0.25,
      fill: 0.5,
      blendMode: 'source-over',
      offset: { x: -4, y: 9 },
      mask: null,
      content: { contentId: 'top', revision: 3 },
    });
    expect(topology.nodesById.bottom).toMatchObject({ order: 0, visible: false, blendMode: 'multiply' });
    // A pre-Fill record reads as Fill 1, as every legacy renderer reads it.
    expect(topology.nodesById.middle).toMatchObject({ order: 1, fill: 1, content: { revision: 6 } });
  });

  it('breaks order ties by record enumeration order, like the legacy stable sort', () => {
    const layers = { b: flat('b', { order: 1 }), a: flat('a', { order: 1 }), c: flat('c', { order: 0 }) };
    const result = migrateFlatLayers(layers, revisionOne);
    expect(result.ok && result.value.roots).toEqual(['c', 'b', 'a']);
  });

  it('only reads its input', () => {
    const layers = deepFreeze({ a: flat('a', { order: 3 }), b: flat('b', { order: 1 }) });
    const before = structuredClone(layers);
    expect(migrateFlatLayers(layers, revisionOne).ok).toBe(true);
    expect(layers).toEqual(before);
  });

  it('migrates an empty record to an empty document', () => {
    const result = migrateFlatLayers({}, revisionOne);
    expect(result.ok && result.value.document.nodes).toEqual([]);
  });

  it('refuses a fractional position instead of rounding it', () => {
    const result = migrateFlatLayers({ a: flat('a', { pos: { x: 0.5, y: 0 } }) }, revisionOne);
    expect(!result.ok && result.refusals.map((entry) => entry.code)).toEqual(['unsupported-structure']);
  });

  it('refuses a record key that is not its layer id, and a non-finite order', () => {
    const mismatch = migrateFlatLayers({ a: flat('b') }, revisionOne);
    expect(!mismatch.ok && mismatch.refusals[0].code).toBe('malformed');
    const nanOrder = migrateFlatLayers({ a: flat('a', { order: Number.NaN }) }, revisionOne);
    expect(!nanOrder.ok && nanOrder.refusals[0].code).toBe('malformed');
  });

  it('refuses out-of-range attributes and bad revisions through validation', () => {
    const opacity = migrateFlatLayers({ a: flat('a', { opacity: 2 }) }, revisionOne);
    expect(!opacity.ok && opacity.refusals[0].code).toBe('malformed');
    const revision = migrateFlatLayers({ a: flat('a') }, { contentRevisionOf: () => -1 });
    expect(!revision.ok && revision.refusals[0].code).toBe('malformed');
  });

  it('returns a refusal when the revision resolver throws', () => {
    const result = migrateFlatLayers(
      { a: flat('a') },
      {
        contentRevisionOf: () => {
          throw new Error('no revision');
        },
      }
    );
    expect(!result.ok && result.refusals[0].code).toBe('malformed');
  });
});

describe('flat documents evaluate identically through the topology (tolerance 0)', () => {
  const cases = [1, 2, 3, 4, 5, 6, 7, 8];

  it.each(cases)('seeded flat fixture %i', (seed) => {
    const random = prng(seed);
    const count = 1 + Math.floor(random() * 6);
    const layers: Record<string, FlatLayerLike> = {};
    const rasters: Record<string, ContentRaster> = {};
    for (let index = 0; index < count; index += 1) {
      const id = `layer-${seed}-${index}`;
      const width = 1 + Math.floor(random() * 9);
      const height = 1 + Math.floor(random() * 9);
      rasters[id] = noise(width, height, random);
      layers[id] = flat(id, {
        // Repeated orders exercise the stable tie-break.
        order: Math.floor(random() * 4),
        visible: random() > 0.2,
        opacity: Math.fround(random()),
        fillOpacity: random() > 0.3 ? Math.fround(random()) : undefined,
        pos: { x: Math.floor(random() * 12) - 4, y: Math.floor(random() * 12) - 4 },
      });
    }
    const frame = { x: -2, y: -1, width: 10, height: 9 };
    const migrated = migrateFlatLayers(layers, revisionOne);
    if (!migrated.ok) throw new Error(JSON.stringify(migrated.refusals));
    const evaluated = evaluateTopology(
      pinTopologySnapshot({ document: migrated.value.document, frame, contents: rasters, masks: {} }),
      { scratchBudgetBytes: 0 }
    );
    if (!evaluated.ok) throw new Error(JSON.stringify(evaluated.refusals));

    const expected = flatOracle(layers, rasters, frame);
    expect(Array.from(evaluated.value.pixels)).toEqual(Array.from(expected));
    // A flat document never needs scratch.
    expect(evaluated.value.scratch.surfacesAllocated).toBe(0);
  });

  it('matches a hand-computed two-layer stack', () => {
    const layers = {
      red: flat('red', { order: 0 }),
      blue: flat('blue', { order: 1, opacity: 0.5, fillOpacity: 0.5, pos: { x: 1, y: 0 } }),
    };
    const rasters = { red: solid(2, 1, [1, 0, 0, 1]), blue: solid(2, 1, [0, 0, 1, 1]) };
    const migrated = migrateFlatLayers(layers, revisionOne);
    if (!migrated.ok) throw new Error('refused');
    const result = evaluateTopology(
      pinTopologySnapshot({
        document: migrated.value.document,
        frame: { x: 0, y: 0, width: 3, height: 1 },
        contents: rasters,
        masks: {},
      }),
      { scratchBudgetBytes: 0 }
    );
    if (!result.ok) throw new Error('refused');
    // Blue at 0.25 over red at x = 1; blue alone at x = 2.
    expect(Array.from(result.value.pixels)).toEqual([1, 0, 0, 1, 0.75, 0, 0.25, 1, 0, 0, 0.25, 0.25]);
  });
});
