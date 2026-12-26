import { describe, expect, it } from 'vitest';
import { LAYER_BLEND_MODES } from '../../../../contexts/layer-types.ts';
import { evaluateTopology, pinTopologySnapshot, type ContentRaster } from '../evaluate.ts';
import { migrateFlatLayers, type FlatLayerLike, type FlatPlacement, type MaterializedContent } from '../migrate.ts';
import { TOPOLOGY_BLEND_MODES } from '../types.ts';
import { UNPRINTABLE_THROWN, flatOracle, noise, prng, solid } from './fixtures.ts';

const flat = (id: string, overrides: Partial<FlatLayerLike> = {}): FlatLayerLike => ({
  id,
  visible: true,
  opacity: 1,
  fillOpacity: 1,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 1, height: 1 },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

/** Every layer's materialized raster is 1x1 at revision 1 unless a test says otherwise. */
const unitContent = { contentOf: (): MaterializedContent => ({ revision: 1, width: 1, height: 1 }) };

/** `contentOf` reading the revision and size of the raster the test supplies. */
const contentFrom = (rasters: Record<string, ContentRaster>) => ({
  contentOf: (id: string): MaterializedContent => ({
    revision: rasters[id].revision,
    width: rasters[id].width,
    height: rasters[id].height,
  }),
});

const codesOf = (result: ReturnType<typeof migrateFlatLayers>) =>
  result.ok ? [] : result.refusals.map((entry) => [entry.code, entry.nodeId]);

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

const at = (x: number, y: number, width: number, height: number): FlatPlacement => ({ x, y, width, height });

describe('flat layer migration', () => {
  it('records the same blend-mode vocabulary as the legacy layer model', () => {
    expect([...TOPOLOGY_BLEND_MODES]).toEqual(LAYER_BLEND_MODES.map((mode) => mode.value));
  });

  it('maps every layer to a root leaf with identical z-order and attributes', () => {
    const layers = {
      top: flat('top', { order: 30, opacity: 0.25, fillOpacity: 0.5, pos: at(-4, 9, 3, 2) }),
      bottom: flat('bottom', { order: -2, visible: false, blendMode: 'multiply' }),
      middle: flat('middle', { order: 7, fillOpacity: undefined }),
    };
    const sizes: Record<string, MaterializedContent> = {
      top: { revision: 3, width: 3, height: 2 },
      bottom: { revision: 6, width: 1, height: 1 },
      middle: { revision: 6, width: 1, height: 1 },
    };
    const result = migrateFlatLayers(layers, { contentOf: (id) => sizes[id] });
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
      content: { contentId: 'top', revision: 3, width: 3, height: 2 },
    });
    expect(topology.nodesById.bottom).toMatchObject({ order: 0, visible: false, blendMode: 'multiply' });
    // A pre-Fill record reads as Fill 1, as every legacy renderer reads it.
    expect(topology.nodesById.middle).toMatchObject({ order: 1, fill: 1, content: { revision: 6 } });
  });

  it('places a baked presentation at its presentation bounds, not at pos, and ignores the baked operations', () => {
    const layers = {
      a: flat('a', {
        pos: at(0, 0, 4, 4),
        presentationBounds: at(5, -2, 2, 3),
        operations: [{ enabled: true }],
      }),
    };
    const result = migrateFlatLayers(layers, { contentOf: () => ({ revision: 2, width: 2, height: 3 }) });
    expect(result.ok && result.value.nodesById.a).toMatchObject({
      offset: { x: 5, y: -2 },
      content: { width: 2, height: 3, revision: 2 },
    });
  });

  it('accepts disabled operations without a baked presentation', () => {
    const result = migrateFlatLayers({ a: flat('a', { operations: [{ enabled: false }] }) }, unitContent);
    expect(result.ok).toBe(true);
  });

  it('breaks order ties by record enumeration order, like the legacy stable sort', () => {
    const layers = { b: flat('b', { order: 1 }), a: flat('a', { order: 1 }), c: flat('c', { order: 0 }) };
    const result = migrateFlatLayers(layers, unitContent);
    expect(result.ok && result.value.roots).toEqual(['c', 'b', 'a']);
  });

  it('only reads its input', () => {
    const layers = deepFreeze({ a: flat('a', { order: 3 }), b: flat('b', { order: 1 }) });
    const before = structuredClone(layers);
    expect(migrateFlatLayers(layers, unitContent).ok).toBe(true);
    expect(layers).toEqual(before);
  });

  it('migrates an empty record to an empty document', () => {
    const result = migrateFlatLayers({}, unitContent);
    expect(result.ok && result.value.document.nodes).toEqual([]);
  });

  it('refuses placements the topology cannot draw 1:1, naming every such layer', () => {
    const layers = {
      fractional: flat('fractional', { order: 0, pos: at(0.5, 0, 1, 1) }),
      scaled: flat('scaled', { order: 1, pos: at(0, 0, 2, 1) }),
      unbaked: flat('unbaked', { order: 2, operations: [{ enabled: false }, { enabled: true }] }),
      empty: flat('empty', { order: 3, pos: at(0, 0, 0, 1) }),
      scaledPresentation: flat('scaledPresentation', { order: 4, presentationBounds: at(0, 0, 1, 3) }),
    };
    // Placement refusals come first; the fractional offset is refused by validation once placement passes.
    expect(codesOf(migrateFlatLayers(layers, unitContent))).toEqual([
      ['unsupported-structure', 'scaled'],
      ['unsupported-structure', 'unbaked'],
      ['unsupported-structure', 'empty'],
      ['unsupported-structure', 'scaledPresentation'],
    ]);
    expect(codesOf(migrateFlatLayers({ fractional: layers.fractional }, unitContent))).toEqual([
      ['unsupported-structure', 'fractional'],
    ]);
  });

  it('refuses empty draw bounds even when the reported raster is empty too', () => {
    const result = migrateFlatLayers(
      { a: flat('a', { pos: at(0, 0, 0, 1) }) },
      { contentOf: () => ({ revision: 1, width: 0, height: 1 }) }
    );
    expect(codesOf(result)).toEqual([['unsupported-structure', 'a']]);
  });

  it('refuses a record key that is not its layer id, and a non-finite order', () => {
    expect(codesOf(migrateFlatLayers({ a: flat('b') }, unitContent))).toEqual([['malformed', 'a']]);
    expect(codesOf(migrateFlatLayers({ a: flat('a', { order: Number.NaN }) }, unitContent))).toEqual([
      ['malformed', 'a'],
    ]);
  });

  it('refuses out-of-range attributes, unknown blend modes and bad revisions through validation', () => {
    expect(codesOf(migrateFlatLayers({ a: flat('a', { opacity: 2 }) }, unitContent))).toEqual([['malformed', 'a']]);
    expect(codesOf(migrateFlatLayers({ a: flat('a', { blendMode: 'plus-lighter' }) }, unitContent))).toEqual([
      ['unsupported-structure', 'a'],
    ]);
    const revision = migrateFlatLayers({ a: flat('a') }, { contentOf: () => ({ revision: -1, width: 1, height: 1 }) });
    expect(codesOf(revision)).toEqual([['malformed', 'a']]);
  });

  it('returns a refusal when the content resolver throws', () => {
    const result = migrateFlatLayers(
      { a: flat('a') },
      {
        contentOf: () => {
          throw new Error('no content');
        },
      }
    );
    expect(codesOf(result)).toEqual([['malformed', null]]);
  });
});

describe('flat documents evaluate identically through the topology (tolerance 0)', () => {
  const evaluateMigrated = (
    layers: Record<string, FlatLayerLike>,
    rasters: Record<string, ContentRaster>,
    frame: { x: number; y: number; width: number; height: number }
  ) => {
    const migrated = migrateFlatLayers(layers, contentFrom(rasters));
    if (!migrated.ok) throw new Error(JSON.stringify(migrated.refusals));
    const pinned = pinTopologySnapshot({ document: migrated.value.document, frame, contents: rasters, masks: {} });
    if (!pinned.ok) throw new Error(JSON.stringify(pinned.refusals));
    const evaluated = evaluateTopology(pinned.value, { scratchBudgetBytes: 0 });
    if (!evaluated.ok) throw new Error(JSON.stringify(evaluated.refusals));
    return evaluated.value;
  };

  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  /** A seeded flat document: overlaps, off-frame layers, hidden layers, repeated orders, missing Fill. */
  const seededFlat = (seed: number) => {
    const random = prng(seed);
    const count = 1 + Math.floor(random() * 6);
    const layers: Record<string, FlatLayerLike> = {};
    const rasters: Record<string, ContentRaster> = {};
    let baked = 0;
    for (let index = 0; index < count; index += 1) {
      const id = `layer-${seed}-${index}`;
      const width = 1 + Math.floor(random() * 9);
      const height = 1 + Math.floor(random() * 9);
      rasters[id] = noise(width, height, random);
      const drawn = at(Math.floor(random() * 12) - 4, Math.floor(random() * 12) - 4, width, height);
      // About half the layers carry a baked presentation away from `pos` (whose size is stale too), with an enabled
      // operation the baked raster already contains: their draw bounds are the presentation bounds.
      const isBaked = random() > 0.5;
      if (isBaked) baked += 1;
      layers[id] = flat(id, {
        order: Math.floor(random() * 4),
        visible: random() > 0.2,
        opacity: Math.fround(random()),
        fillOpacity: random() > 0.3 ? Math.fround(random()) : undefined,
        pos: isBaked ? at(drawn.x + 3, drawn.y - 2, width + 1, height + 2) : drawn,
        presentationBounds: isBaked ? drawn : null,
        operations: isBaked ? [{ enabled: true }] : [],
      });
    }
    return { layers, rasters, baked, count };
  };

  it.each(SEEDS)('seeded flat fixture %i', (seed) => {
    const { layers, rasters } = seededFlat(seed);
    const frame = { x: -2, y: -1, width: 10, height: 9 };
    const evaluated = evaluateMigrated(layers, rasters, frame);
    expect(Array.from(evaluated.pixels)).toEqual(Array.from(flatOracle(layers, rasters, frame)));
    // A flat document never needs scratch.
    expect(evaluated.scratch.surfacesAllocated).toBe(0);
  });

  it('seeds cover both layers drawn at presentation bounds and layers drawn at pos', () => {
    const totals = SEEDS.map(seededFlat).reduce(
      (sum, fixture) => ({ baked: sum.baked + fixture.baked, plain: sum.plain + fixture.count - fixture.baked }),
      { baked: 0, plain: 0 }
    );
    expect(totals.baked).toBeGreaterThan(3);
    expect(totals.plain).toBeGreaterThan(3);
  });

  it('matches a hand-computed two-layer stack whose upper layer is drawn at its presentation bounds', () => {
    const layers = {
      red: flat('red', { order: 0, pos: at(0, 0, 2, 1) }),
      blue: flat('blue', {
        order: 1,
        opacity: 0.5,
        fillOpacity: 0.5,
        pos: at(0, 0, 2, 1),
        presentationBounds: at(1, 0, 2, 1),
      }),
    };
    const rasters = { red: solid(2, 1, [1, 0, 0, 1]), blue: solid(2, 1, [0, 0, 1, 1]) };
    const evaluated = evaluateMigrated(layers, rasters, { x: 0, y: 0, width: 3, height: 1 });
    // Blue at 0.25 over red at x = 1; blue alone at x = 2.
    expect(Array.from(evaluated.pixels)).toEqual([1, 0, 0, 1, 0.75, 0, 0.25, 1, 0, 0, 0.25, 0.25]);
  });
});

describe('migration reads every caller-supplied value once', () => {
  it('reads each layer field, the chosen bounds, each operation and the content answer once', () => {
    const reads: Record<string, number> = {};
    const counted = <T extends object>(prefix: string, values: Record<string, readonly unknown[]>): T => {
      const target = {};
      for (const [key, answers] of Object.entries(values)) {
        const name = `${prefix}.${key}`;
        reads[name] = 0;
        Object.defineProperty(target, key, {
          enumerable: true,
          get: () => answers[Math.min(reads[name]++, answers.length - 1)],
        });
      }
      return target as T;
    };
    const operation = counted<{ enabled: boolean }>('op', { enabled: [false, true] });
    const layer = counted<FlatLayerLike>('layer', {
      id: ['a', 'b'],
      visible: [true, false],
      opacity: [0.5, 2],
      fillOpacity: [0.5, Number.NaN],
      blendMode: ['source-over', 'pass-through'],
      order: [0, Number.NaN],
      pos: [counted('pos', { x: [1, 0.5], y: [2, 0.5], width: [3, 4], height: [1, 0] }), null],
      presentationBounds: [null, at(0, 0, 9, 9)],
      operations: [[operation], [{ enabled: true }]],
    });
    const content = counted<MaterializedContent>('content', { revision: [4, -1], width: [3, 9], height: [1, 9] });
    const result = migrateFlatLayers(
      { a: layer, z: flat('z', { order: 1 }) },
      {
        contentOf: (id) => (id === 'a' ? content : { revision: 1, width: 1, height: 1 }),
      }
    );
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    expect(result.value.nodesById.a).toMatchObject({
      order: 0,
      visible: true,
      opacity: 0.5,
      fill: 0.5,
      blendMode: 'source-over',
      offset: { x: 1, y: 2 },
      content: { revision: 4, width: 3, height: 1 },
    });
    expect(Object.values(reads).every((count) => count === 1)).toBe(true);
  });
});

describe('a thrown value that cannot be printed', () => {
  it.each(UNPRINTABLE_THROWN)('is refused, not rethrown, when contentOf throws %s', (_label, thrown) => {
    const result = migrateFlatLayers(
      { a: flat('a') },
      {
        contentOf: () => {
          throw thrown();
        },
      }
    );
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toEqual([['malformed', null]]);
    expect(result.ok ? '' : result.refusals[0].detail).toBe('flat record could not be read: unprintable thrown value');
  });

  it('keeps the detail of an ordinary thrown Error', () => {
    const result = migrateFlatLayers(
      { a: flat('a') },
      {
        contentOf: () => {
          throw new Error('boom');
        },
      }
    );
    expect(result.ok ? '' : result.refusals[0].detail).toBe('flat record could not be read: Error: boom');
  });
});
