import { beforeAll, describe, expect, it } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { createMaterializationKey, nestedMaterializationKeys } from '../materialization.ts';
import { baseline, blank, LRU_LIMIT, stroke } from './materialization-key.harness.ts';

/**
 * PEWORK-2193: the production table never issues a nested id twice, so equal ids keep meaning equal keys.
 *
 * LRU eviction is the only removal there is today and is what is driven here. A release (PE2192) does not exist yet and is
 * NOT covered: it has to add a case in which a key built after the release carries a fresh id.
 *
 * Own file because it fills the module table to its entry limit, which evicts whatever shares the table.
 */
describe('PEWORK-2193: a nested id is never issued twice', () => {
  const issued: number[] = [];
  let firstKeptBeforeReturn: boolean;
  let returned: number;

  beforeAll(() => {
    // One layer, one stroke: the outer key names exactly one nested id per namespace.
    const replay = replayDurableDocument(
      legacyHistoryToDurable([baseline({ bottom: blank('bottom', 0, '#ff0000') }), stroke('keyret-ids', 1, 'bottom')], {
        documentId: 'keyret-ids',
      }).document
    );
    const assetRegistry = new AssetRegistry();
    const nestedId = (index: number) => {
      const key = createMaterializationKey(replay.layers.bottom!, {
        documentId: `ids-${index}`,
        baselineAssetGeneration: 0,
        operationSetRevision: 1,
        assetRegistry,
      });
      const outer = JSON.parse(key) as { documentSamples: [number, unknown, [unknown, number][]][] };
      return outer.documentSamples[0]![2][0]![1];
    };
    for (let index = 0; index < LRU_LIMIT + 2; index++) issued.push(nestedId(index));
    firstKeptBeforeReturn = nestedMaterializationKeys().some((key) => key.includes('"ids-0"'));
    returned = nestedId(0);
  });

  it('gives every new key an id of its own, past the entry limit', () => {
    expect(nestedMaterializationKeys()).toHaveLength(LRU_LIMIT);
    expect(new Set(issued).size).toBe(LRU_LIMIT + 2);
  });

  it('gives an evicted key a fresh id when it returns', () => {
    expect(firstKeptBeforeReturn).toBe(false);
    expect(issued).not.toContain(returned);
  });
});
