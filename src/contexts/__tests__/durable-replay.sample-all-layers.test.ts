import { describe, expect, it } from 'vitest';

import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { createMaterializationKey, type MaterializationRequest } from '../materialization.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import type { SmudgeToolArgs } from '../../tools/smudge.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';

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

const smudge = (x: number, sampleAllLayers: boolean): SmudgeToolArgs => ({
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
  sampleAllLayers,
});

const stroke = (id: string, layerId: string, args: SmudgeToolArgs): HistoryItem => ({
  id,
  actionName: TOOL_ACTION,
  layerId,
  args,
});

const documentWith = (...items: HistoryItem[]) =>
  legacyHistoryToDurable(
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

const request = (registry: AssetRegistry): MaterializationRequest => ({
  documentId: 'sample-doc',
  baselineAssetGeneration: registry.getDocumentGeneration('sample-doc'),
  operationSetRevision: 0,
  assetRegistry: registry,
});

describe('durable replay of Sample All Layers strokes', () => {
  it('captures the whole document as it was BEFORE the stroke, and only for strokes that need it', () => {
    const document = documentWith(
      stroke('b1', 'bottom', smudge(10, false)),
      stroke('t1', 'top', smudge(40, true)),
      stroke('b2', 'bottom', smudge(70, false))
    );
    const replay = replayDurableDocument(document);
    const top = replay.layers.top;
    const bottom = replay.layers.bottom;

    expect(bottom?.documentSamples).toBeUndefined();
    expect(Object.keys(top?.documentSamples ?? {})).toEqual(['0']);
    const captured = top?.documentSamples?.[0];
    // The bottom layer's first stroke is in the capture, its later one is not, and the top
    // layer is captured without the stroke being replayed.
    expect(captured?.layers.bottom?.operations).toHaveLength(1);
    expect(captured?.layers.top?.operations).toHaveLength(0);
    expect(captured?.frame).toEqual(replay.frame);
    // The capture shares the reducer's frozen records rather than copying pixels or args.
    expect(Object.isFrozen(captured?.layers.bottom)).toBe(true);
  });

  it('keys a stroke on the composite it read, not only on its own operations', () => {
    const registry = new AssetRegistry();
    const sampledOverOneStroke = replayDurableDocument(
      documentWith(stroke('b1', 'bottom', smudge(10, false)), stroke('t1', 'top', smudge(40, true)))
    );
    const sampledOverTwoStrokes = replayDurableDocument(
      documentWith(
        stroke('b1', 'bottom', smudge(10, false)),
        stroke('b2', 'bottom', smudge(70, false)),
        stroke('t1', 'top', smudge(40, true))
      )
    );
    const layerOnly = replayDurableDocument(
      documentWith(stroke('b1', 'bottom', smudge(10, false)), stroke('t1', 'top', smudge(40, false)))
    );
    const keyOf = (replay: typeof layerOnly) => createMaterializationKey(replay.layers.top!, request(registry));

    // The top layer's own operation list is identical in the first two documents; only what
    // lay underneath differs, and the cached raster must not be shared between them.
    expect(sampledOverOneStroke.layers.top?.operations).toEqual(sampledOverTwoStrokes.layers.top?.operations);
    expect(keyOf(sampledOverOneStroke)).not.toBe(keyOf(sampledOverTwoStrokes));
    // Stable for the same document.
    expect(keyOf(sampledOverOneStroke)).toBe(
      keyOf(
        replayDurableDocument(
          documentWith(stroke('b1', 'bottom', smudge(10, false)), stroke('t1', 'top', smudge(40, true)))
        )
      )
    );
    expect(keyOf(layerOnly)).not.toBe(keyOf(sampledOverOneStroke));
  });

  it('keeps keys small and fast when strokes on two layers keep sampling each other', () => {
    const registry = new AssetRegistry();
    const items: HistoryItem[] = [];
    for (let index = 0; index < 40; index++) {
      items.push(stroke(`s${index}`, index % 2 === 0 ? 'top' : 'bottom', smudge(5 + (index % 7) * 10, true)));
    }
    const replay = replayDurableDocument(documentWith(...items));
    const started = performance.now();
    const key = createMaterializationKey(replay.layers.top!, request(registry));
    const elapsed = performance.now() - started;
    // Each capture names nested keys by id, so the key grows with this layer's own strokes,
    // not with the chain of captures (which doubles roughly every two strokes).
    expect(key.length).toBeLessThan(200_000);
    expect(elapsed).toBeLessThan(2_000);
  });
});
