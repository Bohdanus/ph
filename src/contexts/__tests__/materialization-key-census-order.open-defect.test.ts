import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { createMaterializationKey, nestedMaterializationKeys } from '../materialization.ts';
import { takeOutgoingPhotoCensus, isPhotoCensusCurrent, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { baseline, blank, codeUnits, LRU_LIMIT, stroke } from './materialization-key.harness.ts';

/**
 * A SEPARATE CENSUS DEFECT, found under PEWORK-2193 and fixed by PEWORK-2318; it is not part of namespace cleanup.
 *
 * `outgoing-photo-census.ts` puts the nested keys among the roots `isPhotoCensusCurrent` compares by position, and a cache
 * hit moves a key to the end of the interner's recency order. The census sorts its own copy of the keys, so the same keys
 * read the same however recently each was used, while a key that appears, goes or is swapped is still seen.
 *
 * Own file because it fills the module table to its entry limit, which evicts whatever shares the table.
 *
 * LIMITS: the real census is given an idle stand-in Store, and documents are replayed without one. Nothing removes a nested
 * key without adding one yet, so a removal is stood in for by replacing the list the census is handed.
 */

const listed = vi.hoisted(() => ({ override: null as readonly string[] | null }));

vi.mock('../durable-compositor.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../durable-compositor.ts')>();
  return { ...actual, nestedMaterializationKeys: () => listed.override ?? actual.nestedMaterializationKeys() };
});

/** Long enough that the keys differ only after thousands of shared characters. */
const LONG_NAMESPACE = `census-${'p'.repeat(4096)}-`;

const sharedPrefix = (keys: readonly string[]) => {
  const [first = '', ...rest] = keys;
  let length = first.length;
  for (const key of rest) while (key.slice(0, length) !== first.slice(0, length)) length -= 1;
  return length;
};

describe('PEWORK-2318: outgoing-photo census order over the nested keys', () => {
  const presentation = [0, 1].map(() => ({ bitmap: new ArrayBuffer(8), documentIds: ['census-doc'], leases: 0 }));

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
      censusPresentationHoldings: () => presentation,
    };
    return { store: store as never, registry: new AssetRegistry(), openDocumentIds: () => ['census-doc'] };
  }

  type Observation = {
    current: boolean;
    before: readonly string[];
    after: readonly string[];
    left: readonly string[];
  };
  let addition: Observation;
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
        documentId: `${LONG_NAMESPACE}${String(index).padStart(5, '0')}`,
        baselineAssetGeneration: 0,
        operationSetRevision: 1,
        assetRegistry: registry,
      });
    for (let index = 0; index < LRU_LIMIT - 1; index++) intern(index);
    const sources = censusSources();
    const observe = (touch: () => void): Observation => {
      const census = takeOutgoingPhotoCensus(sources);
      if (!census.ok) throw new Error(`the census was refused: ${census.reason} ${census.detail}`);
      const before = nestedMaterializationKeys();
      touch();
      const after = nestedMaterializationKeys();
      const current = isPhotoCensusCurrent(census, sources);
      return { current, before, after, left: nestedMaterializationKeys() };
    };
    addition = observe(() => intern(LRU_LIMIT - 1));
    newestHit = observe(() => intern(LRU_LIMIT - 1));
    oldestHit = observe(() => intern(0));
    eviction = observe(() => intern(LRU_LIMIT));
  });

  afterEach(() => {
    listed.override = null;
  });

  function currentAfter(change: () => void) {
    const sources = censusSources();
    const census = takeOutgoingPhotoCensus(sources);
    if (!census.ok) throw new Error(`the census was refused: ${census.reason} ${census.detail}`);
    change();
    return isPhotoCensusCurrent(census, sources);
  }

  it('refuses after a key is added', () => {
    expect(addition.before).toHaveLength(LRU_LIMIT - 1);
    expect(addition.after).toHaveLength(LRU_LIMIT);
    expect(addition.current).toBe(false);
  });

  it('stays current through a hit on the newest key, which moves nothing', () => {
    expect(newestHit.before).toHaveLength(LRU_LIMIT);
    expect(sharedPrefix(newestHit.before)).toBeGreaterThan(4096);
    expect(newestHit.after).toEqual(newestHit.before);
    expect(newestHit.current).toBe(true);
  });

  it('sees a hit on the oldest key as a reorder of the same keys and the same size', () => {
    expect(oldestHit.after).toEqual([...oldestHit.before.slice(1), oldestHit.before[0]]);
    expect(codeUnits(oldestHit.after)).toBe(codeUnits(oldestHit.before));
  });

  it('stays current when a hit only reordered the nested keys, and leaves the recency order as the hit left it', () => {
    expect(oldestHit.current).toBe(true);
    expect(oldestHit.left).toEqual(oldestHit.after);
  });

  it('refuses after an eviction that swaps one key for another of equal length', () => {
    expect(eviction.after).toHaveLength(LRU_LIMIT);
    expect(codeUnits(eviction.after)).toBe(codeUnits(eviction.before));
    expect(eviction.after.filter((key) => !eviction.before.includes(key))).toHaveLength(1);
    expect(eviction.current).toBe(false);
  });

  it('refuses after a key is removed', () => {
    expect(
      currentAfter(() => {
        listed.override = nestedMaterializationKeys().slice(1);
      })
    ).toBe(false);
  });

  it('still refuses when other roots of the same size change places', () => {
    expect(currentAfter(() => {})).toBe(true);
    expect(currentAfter(() => presentation.reverse())).toBe(false);
  });
});
