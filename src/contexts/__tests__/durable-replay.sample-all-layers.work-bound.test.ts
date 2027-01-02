import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import { createMaterializationKey } from '../materialization.ts';
import type { SmudgeToolArgs } from '../../tools/smudge.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';

// PEWORK-323: the wall-clock test in durable-replay.sample-all-layers.test.ts failed once on a hosted
// runner (2105 ms against 2000 ms) and passed in 82 ms on the next run of identical code. Elapsed time
// there measures the host. This file bounds the WORK instead, which does not depend on the host: the
// number of object nodes the key walks (Object.keys calls, one per node in stableValue) and the number
// of JSON serializations (one per visited layer record and request signature). A key that regrew by
// expanding nested keys as text, or a lost per-call memo, breaks these bounds at 10 strokes.

const size = { width: 200, height: 100 };
const frame = { x: 0, y: 0, ...size };
const pos = { x: 0, y: 0, ...size };

const blankLayer = (id: string, order: number, color: string): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { ...pos },
  presentationBounds: null,
  source: { kind: 'blank', color, opacity: 1, isBedrock: false, pos: { ...pos } },
  operations: [],
});

const smudge = (x: number): SmudgeToolArgs => ({
  toolName: 'smudge',
  size: 10,
  hardness: 100,
  strength: 80,
  points: [
    { x, y: 50 },
    { x: x + 20, y: 50 },
  ],
  algorithm: 2,
  layerBounds: { ...pos },
  documentBounds: { ...frame },
  sampleAllLayers: true,
});

/** `strokes` Sample All Layers strokes alternating between two layers, so each samples the other's captures. */
function alternatingReplay(strokes: number) {
  const items: HistoryItem[] = [];
  for (let index = 0; index < strokes; index++) {
    items.push({
      id: `s${index}`,
      actionName: TOOL_ACTION,
      layerId: index % 2 === 0 ? 'top' : 'bottom',
      args: smudge(5 + (index % 7) * 10),
    });
  }
  const document = legacyHistoryToDurable(
    [
      {
        id: 'baseline',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'bottom',
        documentSource: {
          layers: { bottom: blankLayer('bottom', 0, '#ff0000'), top: blankLayer('top', 1, '#00000000') },
          size,
          frame,
        },
      },
      ...items,
    ],
    { documentId: 'sample-doc' }
  ).document;
  return replayDurableDocument(document);
}

/** The work and the size of one key build, counted rather than timed. */
function measure(strokes: number) {
  const replay = alternatingReplay(strokes);
  const registry = new AssetRegistry();
  const request = {
    documentId: 'sample-doc',
    baselineAssetGeneration: registry.getDocumentGeneration('sample-doc'),
    operationSetRevision: 0,
    assetRegistry: registry,
  };
  const keys = vi.spyOn(Object, 'keys');
  const json = vi.spyOn(JSON, 'stringify');
  try {
    const key = createMaterializationKey(replay.layers.top!, request);
    return { nodeWalks: keys.mock.calls.length, serializations: json.mock.calls.length, keyLength: key.length, key };
  } finally {
    keys.mockRestore();
    json.mockRestore();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('the work of a Sample All Layers key, counted instead of timed (PEWORK-323)', () => {
  it('stays inside a quadratic work bound and a linear key size as strokes grow', () => {
    // Measured before PEWORK-2321: about 8.5 n^2 node walks and 0.6 n^2 serializations at n = 10, falling to
    // 7.9 and 0.5 by n = 40 (the walks are now about 4.5), and about 500 bytes of key per stroke (linear). The bounds leave some room, not an order
    // of magnitude. Each size is asserted as soon as it is measured, so a code change that makes the work
    // explode fails at 10 strokes instead of hanging the run at 40.
    const small = measure(10);
    expect(small.nodeWalks).toBeLessThanOrEqual(10 * 10 * 10);
    expect(small.serializations).toBeLessThanOrEqual(0.75 * 10 * 10 + 4 * 10);
    // Lower bounds: a key that stopped walking its captures would do far less work and must not pass.
    expect(small.nodeWalks).toBeGreaterThanOrEqual(4 * 10 * 10);
    expect(small.serializations).toBeGreaterThanOrEqual(0.25 * 10 * 10);
    expect(small.keyLength).toBeLessThan(700 * 10);

    const medium = measure(20);
    expect(medium.nodeWalks).toBeLessThanOrEqual(10 * 20 * 20);
    expect(medium.serializations).toBeLessThanOrEqual(0.75 * 20 * 20 + 4 * 20);
    // Lower bounds: a key that stopped walking its captures would do far less work and must not pass.
    expect(medium.nodeWalks).toBeGreaterThanOrEqual(4 * 20 * 20);
    expect(medium.serializations).toBeGreaterThanOrEqual(0.25 * 20 * 20);
    expect(medium.keyLength).toBeLessThan(700 * 20);

    const large = measure(40);
    expect(large.nodeWalks).toBeLessThanOrEqual(10 * 40 * 40);
    expect(large.serializations).toBeLessThanOrEqual(0.75 * 40 * 40 + 4 * 40);
    // Lower bounds: a key that stopped walking its captures would do far less work and must not pass.
    expect(large.nodeWalks).toBeGreaterThanOrEqual(4 * 40 * 40);
    expect(large.serializations).toBeGreaterThanOrEqual(0.25 * 40 * 40);
    // Doubling the strokes may at most quadruple the walks (a little over, for the fixed per-key part) and at
    // most double the key (plus the fixed part).
    expect(large.nodeWalks / medium.nodeWalks).toBeLessThanOrEqual(4.4);
    expect(large.keyLength / medium.keyLength).toBeLessThanOrEqual(2.2);
    // The key does not grow with the chain of captures, which doubles roughly every two strokes.
    expect(large.keyLength).toBeLessThan(200_000);
  });

  it('counts the same work and returns the same key for the same history, however warm the interner is', () => {
    const cold = measure(12);
    const warm = measure(12);
    expect(warm.nodeWalks).toBe(cold.nodeWalks);
    expect(warm.serializations).toBe(cold.serializations);
    expect(warm.key).toBe(cold.key);
  });

  // PEWORK-2321: the parts of a key are no longer sorted before the whole key is. The digests were taken from the
  // code that sorted them twice, so a key that changed in any byte fails here.
  it('builds byte for byte the keys that sorting each part first built', () => {
    // 32-bit FNV-1a over the key's code units, with its length.
    const digest = (text: string) => {
      let hash = 0x811c9dc5;
      for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
      return `${text.length}:${hash.toString(16)}`;
    };
    expect([1, 5, 12].map((strokes) => digest(measure(strokes).key))).toEqual([
      '1391:d086ada6',
      '3361:47653b1',
      '6318:658d4f6f',
    ]);
  });

  it('walks each record of the key once', () => {
    // About 4.5 n^2 node walks at n = 40. Sorting operations and captured records a second time took about 7.9.
    expect(measure(40).nodeWalks).toBeLessThanOrEqual(6 * 40 * 40);
  });

  it('keys different histories differently, so a small key is not a collapsed key', () => {
    const base = measure(10).key;
    expect(measure(11).key).not.toBe(base);
    expect(measure(10).key).toBe(base);
  });
});
