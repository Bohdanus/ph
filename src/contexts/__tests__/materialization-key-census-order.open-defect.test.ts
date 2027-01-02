import { beforeAll, describe, expect, it } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { createMaterializationKey, nestedMaterializationKeys } from '../materialization.ts';
import { takeOutgoingPhotoCensus, isPhotoCensusCurrent, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { baseline, blank, codeUnits, LRU_LIMIT, stroke } from './materialization-key.harness.ts';

/**
 * A SEPARATE CENSUS DEFECT, found under PEWORK-2193 and not part of it: releasing superseded key namespaces does not turn
 * the `it.fails` case here green. It has no ticket of its own yet.
 *
 * `outgoing-photo-census.ts` puts the nested keys among the roots `isPhotoCensusCurrent` compares by position. A cache hit
 * only moves a key to the end of the recency order, so a census taken before the hit is refused although the same keys, of
 * the same size, are retained.
 *
 * Own file because it fills the module table to its entry limit, which evicts whatever shares the table.
 *
 * Read against materialization.ts 5cf662fb, outgoing-photo-census.ts 18afb652. LIMITS: the real census is given an idle
 * stand-in Store, and documents are replayed without one.
 */

describe('PEWORK-2193: outgoing-photo census order over the nested keys (separate census defect)', () => {
  function censusSources(): PhotoCensusSources {
    const state = {
      documentId: 'census-doc',
      documentRevision: 1,
      selections: [],
      activeSelectionId: null,
      selectionDraft: { status: 'idle' },
      toolName: 'draw',
      durableRenderProjection: null,
      selectionClipboard: null,
    };
    const store = {
      getCurrentState: () => state,
      replayAnchor: { current: null },
      previewLayers: { current: {} },
      currentArgs: { current: { toolName: 'draw' } },
      currentArgsForCommit: { current: { toolName: 'draw' } },
      transientToolPreview: { current: false },
      hasPendingHistoryReplayPresentation: () => false,
      canvasRef: { current: null },
      toolOverlayRef: { current: null },
      rectOverlayRef: { current: null },
      selectionAntsOverlayRef: { current: null },
      censusPresentationHoldings: () => [],
    };
    return { store: store as never, registry: new AssetRegistry(), openDocumentIds: () => ['census-doc'] };
  }

  type Observation = { current: boolean; before: readonly string[]; after: readonly string[] };
  let newestHit: Observation;
  let oldestHit: Observation;
  let eviction: Observation;

  beforeAll(() => {
    // One layer, one stroke: one nested key per namespace, and equal length for equal-length document ids.
    const replay = replayDurableDocument(
      legacyHistoryToDurable(
        [baseline({ bottom: blank('bottom', 0, '#ff0000') }), stroke('keyret-census', 1, 'bottom')],
        { documentId: 'keyret-census' }
      ).document
    );
    const registry = new AssetRegistry();
    const intern = (index: number) =>
      createMaterializationKey(replay.layers.bottom!, {
        documentId: `census-${String(index).padStart(5, '0')}`,
        baselineAssetGeneration: 0,
        operationSetRevision: 1,
        assetRegistry: registry,
      });
    for (let index = 0; index < LRU_LIMIT; index++) intern(index);
    const sources = censusSources();
    const observe = (touch: () => void): Observation => {
      const census = takeOutgoingPhotoCensus(sources);
      if (!census.ok) throw new Error(`the census was refused: ${census.reason} ${census.detail}`);
      const before = nestedMaterializationKeys();
      touch();
      const after = nestedMaterializationKeys();
      return { current: isPhotoCensusCurrent(census, sources), before, after };
    };
    newestHit = observe(() => intern(LRU_LIMIT - 1));
    oldestHit = observe(() => intern(0));
    eviction = observe(() => intern(LRU_LIMIT));
  });

  it('stays current through a hit on the newest key, which moves nothing', () => {
    expect(newestHit.before).toHaveLength(LRU_LIMIT);
    expect(newestHit.after).toEqual(newestHit.before);
    expect(newestHit.current).toBe(true);
  });

  it('sees a hit on the oldest key as a reorder of the same keys and the same size', () => {
    expect(oldestHit.after).toEqual([...oldestHit.before.slice(1), oldestHit.before[0]]);
    expect(codeUnits(oldestHit.after)).toBe(codeUnits(oldestHit.before));
  });

  it('refuses after an eviction that swaps one key for another of equal length', () => {
    expect(eviction.after).toHaveLength(LRU_LIMIT);
    expect(codeUnits(eviction.after)).toBe(codeUnits(eviction.before));
    expect(eviction.after.filter((key) => !eviction.before.includes(key))).toHaveLength(1);
    expect(eviction.current).toBe(false);
  });

  it.fails(
    'OPEN (census defect, not namespace cleanup): stays current when a hit only reordered the nested keys',
    () => {
      expect(oldestHit.current).toBe(true);
    }
  );
});
