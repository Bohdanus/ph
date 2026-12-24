// PROPOSED (reviewer batch R, must pass at HEAD 5c32082cd). Place as
// src/contexts/__tests__/history-append.paint-backing-scale.test.ts.
// The adapter test pins that a paint source carries `backingScale`; nothing pinned the append-side canonical key
// check, so dropping the key from the allowed list (the durable append would then be refused as non-canonical),
// accepting a non-positive scale, or skipping the legacy/durable comparison all survived.
// Kills mutants G1-62 and G1-64. (G1-63, `scale <= 0` -> `scale < 0`, is not killable: a legacy scale of 0 is already
// refused as malformed by the adapter, and a planned 0 against a positive legacy scale fails the comparison.)
import { describe, expect, it } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import {
  deriveCreateLayerEntry,
  validatePlannedDurableEntry,
  type SourceBackedEntryContext,
} from '../history-append.ts';
import type { DurableHistoryEntry } from '../history-model.ts';
import type { HistoryItem } from '../history-types.ts';
import type { LayerSource } from '../layer-types.ts';
import { NEW_LAYER_ACTION } from '../../util/constants.ts';

const documentId = 'paint-backing-scale-doc';
const position = { x: 12, y: 18, width: 40, height: 30 };

function context(registry: AssetRegistry): SourceBackedEntryContext {
  return { documentId, registry, preLayers: new Map() };
}
function paintSource(backingScale: number): LayerSource {
  return {
    kind: 'tool',
    args: { toolName: 'pencil' } as never,
    isBedrock: false,
    pos: position,
    backingScale,
  } as LayerSource;
}
function item(layerSource: LayerSource): HistoryItem {
  return {
    id: 'create-paint',
    actionName: NEW_LAYER_ACTION,
    layerId: 'paint-layer',
    layerSource,
  };
}
function withScale(entry: DurableHistoryEntry, backingScale: unknown): DurableHistoryEntry {
  if (entry.operation.kind !== 'create-layer') throw new Error('expected create-layer');
  const layer = entry.operation.layer;
  return {
    ...entry,
    operation: {
      ...entry.operation,
      layer: { ...layer, source: { ...layer.source, backingScale } as never },
    },
  };
}

describe('paint backing scale in the durable append plan', () => {
  it('publishes a paint source with its backing scale and accepts it as canonical', () => {
    const registry = new AssetRegistry();
    try {
      const create = item(paintSource(2));
      const planned = deriveCreateLayerEntry(create, context(registry));
      if (!planned || planned.operation.kind !== 'create-layer') throw new Error('expected a planned create');
      expect(planned.operation.layer.source).toMatchObject({
        kind: 'paint',
        toolName: 'pencil',
        backingScale: 2,
      });
      expect(validatePlannedDurableEntry(create, planned, null, new Map(), registry, documentId)).toBeNull();
    } finally {
      registry.shutdown();
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '2'])('refuses a planned backing scale of %s', (scale) => {
    const registry = new AssetRegistry();
    try {
      const create = item(paintSource(2));
      const planned = deriveCreateLayerEntry(create, context(registry));
      if (!planned) throw new Error('expected a planned create');
      expect(
        validatePlannedDurableEntry(create, withScale(planned, scale), null, new Map(), registry, documentId)
      ).not.toBeNull();
    } finally {
      registry.shutdown();
    }
  });

  it('refuses a planned backing scale that differs from the legacy source', () => {
    const registry = new AssetRegistry();
    try {
      const create = item(paintSource(2));
      const planned = deriveCreateLayerEntry(create, context(registry));
      if (!planned) throw new Error('expected a planned create');
      expect(validatePlannedDurableEntry(create, withScale(planned, 1.5), null, new Map(), registry, documentId)).toBe(
        'the durable paint backing scale does not match the legacy source'
      );
    } finally {
      registry.shutdown();
    }
  });
});
