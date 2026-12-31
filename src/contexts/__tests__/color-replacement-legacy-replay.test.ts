import { afterEach, describe, expect, it, vi } from 'vitest';

import { replayHistory, type HistoryReplayDependencies } from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerSource } from '../layer-types.ts';
import type { ColorReplacementToolArgs } from '../../tools/colorReplacement.ts';
import { NEW_LAYER_ACTION, TOOL_ACTION } from '../../util/constants.ts';

const size = { width: 5, height: 1 };
const source = [0, 0, 0, 255, 120, 120, 120, 137, 0, 0, 0, 91, 0, 0, 0, 41, 0, 0, 0, 200];
const expectedPixels = (match: readonly number[]) => [...source.slice(0, 4), ...match, ...source.slice(8)];
// Golden matched pixels from running the processor at 8c820a2b and 77d5d7ab.
const fullTint = [255, 66, 66, 137];
const featheredTint = [165, 102, 102, 137];

class Raster {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
  }

  getContext() {
    return {
      drawImage: (input: Raster) => this.pixels.set(input.pixels),
      getImageData: () => ({ ...size, data: this.pixels.slice() }),
      putImageData: ({ data }: ImageData) => this.pixels.set(data),
    };
  }
}

const layerSource = {
  kind: 'blank',
  color: '#000000',
  opacity: 1,
  pos: { x: 0, y: 0, ...size },
} satisfies LayerSource;

function timeline(overrides: Partial<ColorReplacementToolArgs>): HistoryItem[] {
  const args: ColorReplacementToolArgs = {
    toolName: 'color-replacement',
    alpha: 1,
    color: '#ff0000',
    lineWidth: 4,
    tolerance: 0,
    limits: 'contiguous',
    sampling: 'current-layer',
    smoothness: 4,
    sampleColor: { r: 120, g: 120, b: 120, a: 137 },
    points: [{ x: 1.5, y: 0.5 }],
    ...overrides,
  };
  return [
    { id: 'base', actionName: NEW_LAYER_ACTION, layerId: 'layer', layerSource },
    { id: 'stroke', actionName: TOOL_ACTION, layerId: 'layer', args },
  ];
}

function setupReplay() {
  vi.stubGlobal('OffscreenCanvas', Raster);
  const applyRasterTool = vi.fn<HistoryReplayDependencies['applyRasterTool']>((layer, args, { processor }) => {
    if (!layer.bitmap || !processor?.imageProcessor) throw new Error('Replay did not resolve a raster processor');
    expect(processor.replay.version).toBe(1);
    const [bitmap] = processor.imageProcessor({ size, bitmap: layer.bitmap })(args);
    return { ...layer, bitmap };
  });
  const dependencies: HistoryReplayDependencies = {
    createLayer: ({ layerId }): Layer => {
      const raster = new Raster(size.width, size.height);
      raster.pixels.set(source);
      return {
        id: layerId,
        name: 'Layer',
        isBedrock: false,
        tmpCanvas: null,
        bitmap: raster as unknown as OffscreenCanvas,
        visible: true,
        opacity: 1,
        locked: false,
        blendMode: 'source-over',
        order: 1,
        pos: { ...layerSource.pos },
        presentationBounds: null,
        operations: [],
      };
    },
    applyRasterTool,
  };
  return {
    applyRasterTool,
    pixelsAt: (history: HistoryItem[], index: number) => {
      const replay = replayHistory(history, index, size, dependencies);
      expect(replay.diagnostics).toEqual([]);
      const raster = replay.layers.layer.bitmap as unknown as Raster;
      return Array.from(raster.pixels);
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('legacy Color Replacement history recomputation', () => {
  it('replays the same unversioned record at current v1 across undo and redo cursors', () => {
    const { applyRasterTool, pixelsAt } = setupReplay();
    // JSON round-trip the operation metadata only. The fixture supplies the source raster.
    const history: HistoryItem[] = JSON.parse(JSON.stringify(timeline({})));
    expect(history[1]).not.toHaveProperty('processorVersion');
    const recomputed = pixelsAt(history, 1);
    expect(recomputed).toEqual(expectedPixels(featheredTint));
    expect(pixelsAt(history, 0)).toEqual(source);
    expect(pixelsAt(history, 1)).toEqual(expectedPixels(featheredTint));
    expect(applyRasterTool).toHaveBeenCalledTimes(2);
    // Historical v1 gave full tint for this exact input. Recording v1 alone cannot select that result.
    expect(recomputed).not.toEqual(expectedPixels(fullTint));
  });

  it.each([
    { limits: 'contiguous', lineWidth: 1, smoothness: 4, expected: featheredTint },
    { limits: 'contiguous', lineWidth: 4, smoothness: 0, expected: fullTint },
    { limits: 'discontinuous', lineWidth: 4, smoothness: 4, expected: featheredTint },
  ] as const)('preserves the historical control for $limits size $lineWidth smoothness $smoothness', (control) => {
    const { pixelsAt } = setupReplay();
    const { expected, ...args } = control;
    expect(pixelsAt(timeline(args), 1)).toEqual(expectedPixels(expected));
  });
});
