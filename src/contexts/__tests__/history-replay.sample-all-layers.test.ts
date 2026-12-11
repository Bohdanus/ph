import { describe, expect, it, vi } from 'vitest';

import { replayHistory, type HistoryReplayDependencies, type RasterReplayContext } from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerSource } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { NEW_LAYER_ACTION, TOOL_ACTION } from '../../util/constants.ts';

const initialSize = { width: 400, height: 300 };
const layerSource = {
  kind: 'blank',
  color: '#ffffff',
  opacity: 1,
  pos: { x: 0, y: 0, width: 400, height: 300 },
} satisfies LayerSource;

const createTestLayer = (id: string, order: number): Layer => ({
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
  pos: { ...layerSource.pos },
  presentationBounds: null,
  operations: [],
});

const smudgeArgs = {
  toolName: 'smudge',
  size: 10,
  hardness: 100,
  strength: 50,
  points: [{ x: 1, y: 1 }],
  algorithm: 2,
  sampleAllLayers: true,
} as unknown as ToolArgs;

describe('legacy replay context for Sample All Layers', () => {
  it('hands each raster step the document replayed up to, and not including, that step', () => {
    let order = 0;
    const contexts: Array<{ layerId: string; context: RasterReplayContext }> = [];
    const dependencies: HistoryReplayDependencies = {
      createLayer: ({ layerId }) => createTestLayer(layerId, order++),
      applyRasterTool: vi.fn((layer: Layer, _args: ToolArgs, context: RasterReplayContext) => {
        contexts.push({ layerId: layer.id, context });
        // Mark the layer so a later step can see whether this one is in its context.
        return { ...layer, name: `${layer.name}+stroke` };
      }),
    };
    const history: HistoryItem[] = [
      { id: 'new-bottom', actionName: NEW_LAYER_ACTION, layerId: 'bottom', layerSource },
      { id: 'new-top', actionName: NEW_LAYER_ACTION, layerId: 'top', layerSource },
      { id: 'stroke-bottom', actionName: TOOL_ACTION, layerId: 'bottom', args: smudgeArgs },
      { id: 'stroke-top', actionName: TOOL_ACTION, layerId: 'top', args: smudgeArgs },
    ];

    replayHistory(history, history.length - 1, initialSize, dependencies);

    expect(contexts.map((entry) => entry.layerId)).toEqual(['bottom', 'top']);
    const [first, second] = contexts;
    // The first stroke sees both layers untouched.
    expect(first?.context.layers.bottom?.name).toBe('bottom');
    expect(first?.context.layers.top?.name).toBe('top');
    // The second sees the first stroke applied and itself not yet applied.
    expect(second?.context.layers.bottom?.name).toBe('bottom+stroke');
    expect(second?.context.layers.top?.name).toBe('top');
    expect(second?.context.documentFrame).toEqual({ x: 0, y: 0, ...initialSize });
  });
});
