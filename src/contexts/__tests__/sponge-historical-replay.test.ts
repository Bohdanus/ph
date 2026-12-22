import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import type { BitmapSource } from '../general-types.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayHistory, type HistoryReplayDependencies } from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import type { SpongeToolArgs } from '../../tools/sponge.ts';

const size = { width: 16, height: 16 };
const colors = [
  [194, 150, 130, 255],
  [24, 40, 154, 192],
  [16, 80, 224, 255],
  [220, 90, 35, 128],
];
const samples = [
  [6, 8],
  [7, 8],
  [8, 8],
  [9, 8],
  [10, 8],
  [8, 7],
  [8, 9],
  [8, 5],
];

// Captured by running the actual Sponge processor at bb4c414897c52c6f468e391557be630da5178531
// (sponge.ts a19d855c, scene-linear-tonal.ts a0dfde4e) on this raster and stroke.
// These are historical output bytes, not a second implementation of the color math.
const historical = {
  guarded: [
    [16, 80, 224, 255],
    [221, 89, 32, 128],
    [199, 148, 125, 255],
    [24, 40, 154, 192],
    [16, 80, 224, 255],
    [15, 80, 225, 255],
    [15, 80, 225, 255],
    [16, 80, 224, 255],
  ],
  unguarded: [
    [0, 73, 238, 255],
    [228, 82, 0, 128],
    [217, 139, 103, 255],
    [24, 40, 154, 192],
    [16, 80, 224, 255],
    [0, 74, 236, 255],
    [0, 74, 236, 255],
    [16, 80, 224, 255],
  ],
  desaturate: [
    [29, 85, 210, 255],
    [183, 118, 94, 128],
    [169, 159, 154, 255],
    [24, 40, 154, 192],
    [16, 80, 224, 255],
    [62, 96, 163, 255],
    [76, 98, 141, 255],
    [16, 80, 224, 255],
  ],
  legacy: [
    [9, 80, 241, 255],
    [255, 82, 9, 128],
    [222, 144, 108, 255],
    [24, 40, 154, 192],
    [16, 80, 224, 255],
    [3, 81, 255, 255],
    [3, 81, 255, 255],
    [16, 80, 224, 255],
  ],
};

// Captured at 806f8a4cb69b923ba2d5ee336e2ea317e297d232, sponge.ts def55c60 and
// scene-linear-tonal.ts 06be2675, using the same input. A difference here records an
// unresolved compatibility issue for PEWORK-83; it is not a migration or a repair.
const current = {
  guarded: [
    [0, 74, 236, 255],
    [228, 82, 0, 128],
    [217, 139, 103, 255],
    [24, 40, 154, 192],
    [16, 80, 224, 255],
    [0, 74, 236, 255],
    [0, 74, 236, 255],
    [16, 80, 224, 255],
  ],
  unguarded: [
    [0, 73, 238, 255],
    [233, 74, 0, 128],
    [217, 139, 103, 255],
    [24, 40, 154, 192],
    [16, 80, 224, 255],
    [0, 54, 255, 255],
    [0, 54, 255, 255],
    [16, 80, 224, 255],
  ],
};

class RecordingCanvas {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    const pixels = this.pixels;
    const width = this.width;
    const height = this.height;
    return {
      drawImage(source: { pixels: Uint8ClampedArray }) {
        pixels.set(source.pixels);
      },
      getImageData() {
        return { data: pixels.slice(), width, height, colorSpace: 'srgb' };
      },
      putImageData(image: ImageData) {
        pixels.set(image.data);
      },
    };
  }
}

beforeEach(() => vi.stubGlobal('OffscreenCanvas', RecordingCanvas));
afterEach(() => vi.unstubAllGlobals());

function sourcePixels() {
  const pixels = new Uint8ClampedArray(size.width * size.height * 4);
  for (let y = 0; y < size.height; y++)
    for (let x = 0; x < size.width; x++) pixels.set(colors[(x + 2 * y) % colors.length]!, (y * size.width + x) * 4);
  return pixels;
}

const args: SpongeToolArgs = {
  toolName: 'sponge',
  mode: 'saturate',
  vibrance: true,
  sceneLinear: true,
  flow: 80,
  size: 6,
  hardness: 0,
  points: [{ x: 8.25, y: 8.25 }],
  selection: {
    points: [
      [
        { x: 6, y: 6 },
        { x: 9, y: 6 },
        { x: 9, y: 11 },
        { x: 6, y: 11 },
      ],
    ],
    featherRadius: 0,
    antiAlias: true,
  },
};

function sample(pixels: Uint8ClampedArray) {
  return samples.map(([x, y]) => Array.from(pixels.slice((y! * size.width + x!) * 4, (y! * size.width + x! + 1) * 4)));
}

function replay(overrides: Partial<SpongeToolArgs>, version?: number) {
  const pixels = sourcePixels();
  const bitmap = { ...size, pixels, close() {} } as unknown as BitmapSource;
  const pos = { x: 0, y: 0, ...size };
  const layer: Layer = {
    id: 'layer',
    name: 'layer',
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
  };
  // The old action was serialized without processorVersion. Exercise the same
  // JSON boundary for both that shape and the explicit v1 form.
  const stored = JSON.parse(
    JSON.stringify({
      id: 'stroke',
      actionName: TOOL_ACTION,
      layerId: 'layer',
      args: { ...args, ...overrides },
      ...(version === undefined ? {} : { processorVersion: version }),
    })
  ) as HistoryItem;
  const history: HistoryItem[] = [
    { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'layer', documentSource: { layers: { layer }, size } },
    stored,
  ];
  const applyRasterTool = vi.fn<HistoryReplayDependencies['applyRasterTool']>((previous, toolArgs, context) => {
    if (!context.processor || !previous.bitmap) throw new Error('Missing replay processor or raster');
    const [result] = context.processor.imageProcessor({ bitmap: previous.bitmap, size })(toolArgs);
    return { ...previous, bitmap: result };
  });
  const dependencies: HistoryReplayDependencies = {
    createLayer: () => {
      throw new Error('Unexpected layer creation');
    },
    applyRasterTool,
  };
  const undone = replayHistory(history, 0, size, dependencies);
  expect(undone.layers.layer?.bitmap).toBe(bitmap);
  expect(applyRasterTool).not.toHaveBeenCalled();
  const redone = replayHistory(history, 1, size, dependencies);
  expect(redone.diagnostics).toEqual([]);
  expect(applyRasterTool).toHaveBeenCalledTimes(1);
  expect(history).toHaveLength(2);
  const output = redone.layers.layer?.bitmap as unknown as RecordingCanvas;
  return { pixels: output.pixels, history, input: pixels };
}

describe('historical scene-linear Sponge replay', () => {
  it.each([undefined, 1])('characterizes the incompatible guarded stroke at version %s', (version) => {
    const { pixels, history, input } = replay({}, version);
    expect(sample(pixels)).toEqual(current.guarded);
    expect(sample(pixels)).not.toEqual(historical.guarded);
    expect(sample(pixels).slice(3, 5)).toEqual(sample(input).slice(3, 5));
    const converted = legacyHistoryToDurable(history, { documentId: 'sponge-proof' });
    expect(converted.diagnostics).toEqual([]);
    expect(converted.document.history.map((entry) => entry.operation)).toContainEqual(
      expect.objectContaining({ kind: 'apply-raster-processor', processorId: 'sponge', version: 1 })
    );
  });

  it('also differs with the clipping guard off', () => {
    const { pixels } = replay({ vibrance: false });
    expect(sample(pixels)).toEqual(current.unguarded);
    expect(sample(pixels)).not.toEqual(historical.unguarded);
  });

  it.each([false, undefined])('preserves the legacy arithmetic with sceneLinear %s', (sceneLinear) => {
    expect(sample(replay({ sceneLinear }).pixels)).toEqual(historical.legacy);
  });

  it('preserves the sampled Desaturate output', () => {
    expect(sample(replay({ mode: 'desaturate' }).pixels)).toEqual(historical.desaturate);
  });

  it('leaves the raster unchanged when coverage is empty', () => {
    const { pixels, input } = replay({ points: [] });
    expect(pixels).toEqual(input);
  });
});
