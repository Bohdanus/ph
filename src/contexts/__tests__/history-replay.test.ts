import { describe, expect, it, vi } from 'vitest';

import { replayHistory, type HistoryReplayDependencies } from '../history-replay.ts';
import { deriveSetLayerPropertiesEntry } from '../history-adapter.ts';
import { documentAffineToLayerLocal, rotationAffineAroundPoint } from '../affine-transform.ts';
import type { Selection } from '../general-types.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerSource } from '../layer-types.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import {
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  NEW_LAYER_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
  OPEN_DOCUMENT_ACTION,
  RENAME_LAYER_ACTION,
  SELECTION_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_OPACITY_ACTION,
  SHOW_LAYER_ACTION,
  TOOL_ACTION,
  UNLOCK_LAYER_ACTION,
} from '../../util/constants.ts';

const layerId = 'layer-1';
const initialSize = { width: 400, height: 300 };
const layerSource = {
  kind: 'blank',
  color: '#ffffff',
  opacity: 1,
  pos: { x: 4, y: 8, width: 100, height: 80 },
} satisfies LayerSource;

function createTestLayer(id: string): Layer {
  return {
    id,
    name: 'Layer',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    pos: { ...layerSource.pos },
    presentationBounds: null,
    operations: [],
  };
}

function createDependencies() {
  const createLayer = vi.fn((input: Parameters<HistoryReplayDependencies['createLayer']>[0]) =>
    createTestLayer(input.layerId)
  );
  const applyRasterTool = vi.fn((layer: Layer) => layer);

  return { createLayer, applyRasterTool } satisfies HistoryReplayDependencies;
}

function newLayerHistoryItem(): HistoryItem {
  return { id: 'new-layer', actionName: NEW_LAYER_ACTION, layerId, layerSource };
}

describe('replayHistory', () => {
  it('retains blur, color, and levels actions as enabled layer operations without rasterizing', () => {
    const dependencies = createDependencies();
    const toolArgs = [
      { toolName: 'blur', radius: 3 },
      { toolName: 'color', grayscale: 0.2, sepia: 0.1, saturation: 0.3 },
      { toolName: 'levels', brightness: 10, contrast: -5 },
    ] as const;
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      ...toolArgs.map((args): HistoryItem => ({
        id: `${args.toolName}-action`,
        actionName: TOOL_ACTION,
        layerId,
        args,
      })),
    ];

    const result = replayHistory(history, history.length - 1, initialSize, dependencies);

    expect(result.layers[layerId].operations).toEqual([
      { id: 'blur-action', args: { toolName: 'blur', radius: 3 }, enabled: true },
      { id: 'color-action', args: { toolName: 'color', grayscale: 0.2, sepia: 0.1, saturation: 0.3 }, enabled: true },
      { id: 'levels-action', args: { toolName: 'levels', brightness: 10, contrast: -5 }, enabled: true },
    ]);
    expect(dependencies.applyRasterTool).not.toHaveBeenCalled();
  });

  it('replays a Blur brush stroke through the raster tool and every other Blur shape as a retained filter', () => {
    const dependencies = createDependencies();
    const stroke = {
      toolName: 'blur',
      radius: 3,
      points: [{ x: 4, y: 4 }],
      size: 10,
      hardness: 50,
      strength: 60,
    } as const;
    const wholeLayerShapes = [
      { toolName: 'blur', radius: 3 },
      // The shape the removed first focus-stroke build recorded: points and a frame, no strength.
      { toolName: 'blur', radius: 5, points: [{ x: 4, y: 4 }], rasterBounds: { x: 0, y: 0, width: 9, height: 9 } },
      { toolName: 'blur', radius: 6, points: [], strength: 60 },
    ] as const;
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      ...[wholeLayerShapes[0], stroke, wholeLayerShapes[1], wholeLayerShapes[2]].map((args, index): HistoryItem => ({
        id: `blur-${index}`,
        actionName: TOOL_ACTION,
        layerId,
        args,
      })),
    ];

    const result = replayHistory(history, history.length - 1, initialSize, dependencies);

    // The three whole-layer shapes are retained filter operations, in order, with their args untouched.
    expect(result.layers[layerId].operations).toEqual([
      { id: 'blur-0', args: wholeLayerShapes[0], enabled: true },
      { id: 'blur-2', args: wholeLayerShapes[1], enabled: true },
      { id: 'blur-3', args: wholeLayerShapes[2], enabled: true },
    ]);
    // The stroke is a raster edit: handed to the raster tool with the processor it was recorded with.
    expect(dependencies.applyRasterTool).toHaveBeenCalledTimes(1);
    const [, args, context] = dependencies.applyRasterTool.mock.calls[0]! as unknown as Parameters<
      HistoryReplayDependencies['applyRasterTool']
    >;
    expect(args).toBe(stroke);
    expect(context.processor).toBe(toolProcessors.blur);
  });

  it('applies reposition resize only to the layer logical position without rasterizing', () => {
    const dependencies = createDependencies();
    const resize = { x: 20, y: 30, width: 250, height: 160 };
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      { id: 'resize', actionName: TOOL_ACTION, layerId, args: { toolName: 'reposition', resize } },
    ];

    const result = replayHistory(history, history.length - 1, initialSize, dependencies);

    const made = createTestLayer(layerId);
    // The scale is noted for later raster steps (PEWORK-2027); the raster itself is untouched.
    expect(result.layers[layerId]).toEqual({
      ...made,
      pos: resize,
      contentFrame: { x: 0, y: 0, scaleX: resize.width / made.pos.width, scaleY: resize.height / made.pos.height },
    });
    expect(dependencies.applyRasterTool).not.toHaveBeenCalled();
  });

  it('forgets an earlier scale when a layer source is replaced, the raster being new', () => {
    const resize = { x: 20, y: 30, width: 250, height: 160 };
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      { id: 'resize', actionName: TOOL_ACTION, layerId, args: { toolName: 'reposition', resize } },
      { id: 'retype', actionName: REPLACE_LAYER_SOURCE_ACTION, layerId, args: { source: { kind: 'tool' } } },
    ];

    const result = replayHistory(history, history.length - 1, initialSize, createDependencies());

    expect(result.layers[layerId]!.lastHistoryId).toBe('retype');
    expect(result.layers[layerId]!.contentFrame).toBeUndefined();
  });

  it('keeps the unpromoted blank raster through reposition and successive rotated crop replay', () => {
    const raster = {} as NonNullable<Layer['tmpCanvas']>;
    const baselineLayer: Layer = { ...createTestLayer(layerId), source: layerSource, tmpCanvas: raster };
    const previousFrame = { x: 0, y: 0, ...initialSize };
    const nextFrame = { x: 40, y: 30, width: 160, height: 120 };
    const transform = rotationAffineAroundPoint(-Math.PI / 6, {
      x: nextFrame.x + nextFrame.width / 2,
      y: nextFrame.y + nextFrame.height / 2,
    });
    const nextFrameAfterCrop = { x: 30, y: 25, width: 140, height: 105 };
    const followUpTransform = rotationAffineAroundPoint(Math.PI / 12, {
      x: nextFrameAfterCrop.x + nextFrameAfterCrop.width / 2,
      y: nextFrameAfterCrop.y + nextFrameAfterCrop.height / 2,
    });
    const baseline: HistoryItem = {
      id: 'baseline',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId,
      documentSource: { layers: { [layerId]: baselineLayer }, size: initialSize, frame: previousFrame },
    };
    const history: HistoryItem[] = [
      baseline,
      { id: 'move', actionName: TOOL_ACTION, layerId, args: { toolName: 'reposition', move: { x: 20, y: 30 } } },
      {
        id: 'rotated-crop',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        args: { previousFrame, nextFrame, transform },
      },
      {
        id: 'rotated-crop-follow-up',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        args: { previousFrame: nextFrame, nextFrame: nextFrameAfterCrop, transform: followUpTransform },
      },
    ];

    const moved = replayHistory(history, 1, initialSize, createDependencies()).layers[layerId]!;
    expect(moved.tmpCanvas).toBe(raster);
    expect(moved.bitmap).toBeNull();
    expect(moved.presentationBounds).toBeNull();

    const cropped = replayHistory(history, 2, initialSize, createDependencies()).layers[layerId]!;
    expect(cropped.tmpCanvas).toBe(raster);
    expect(cropped.bitmap).toBeNull();
    expect(cropped.presentationBounds).toBeNull();
    expect(cropped.operations).toHaveLength(1);

    const croppedTwice = replayHistory(history, 3, initialSize, createDependencies()).layers[layerId]!;
    expect(croppedTwice.tmpCanvas).toBe(raster);
    expect(croppedTwice.bitmap).toBeNull();
    expect(croppedTwice.presentationBounds).toBeNull();
    expect(croppedTwice.operations).toHaveLength(2);

    for (const invalidatedLayer of [
      { ...baselineLayer, bitmap: {} as NonNullable<Layer['bitmap']> },
      { ...baselineLayer, presentationBounds: { x: 0, y: 0, width: 100, height: 80 } },
    ]) {
      const invalidated = replayHistory(
        [
          { ...baseline, documentSource: { ...baseline.documentSource!, layers: { [layerId]: invalidatedLayer } } },
          history[1]!,
        ],
        1,
        initialSize,
        createDependencies()
      ).layers[layerId]!;
      expect(invalidated.tmpCanvas).toBeNull();
    }
  });

  it('keeps only unpromoted retained-paint rasters through rotated crop replay', () => {
    const raster = {} as NonNullable<Layer['tmpCanvas']>;
    const previousFrame = { x: 0, y: 0, ...initialSize };
    const nextFrame = { x: 40, y: 30, width: 160, height: 120 };
    const transform = rotationAffineAroundPoint(-Math.PI / 6, {
      x: nextFrame.x + nextFrame.width / 2,
      y: nextFrame.y + nextFrame.height / 2,
    });
    const paintSource = {
      kind: 'tool',
      args: { ...defaultSettings.brush, toolName: 'brush' },
      pos: { ...layerSource.pos },
    } satisfies LayerSource;
    const baselineLayer: Layer = { ...createTestLayer(layerId), source: paintSource, tmpCanvas: raster };
    const baseline: HistoryItem = {
      id: 'baseline',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId,
      documentSource: { layers: { [layerId]: baselineLayer }, size: initialSize, frame: previousFrame },
    };
    const crop: HistoryItem = {
      id: 'rotated-crop',
      actionName: SET_DOCUMENT_FRAME_ACTION,
      layerId: 'document',
      args: { previousFrame, nextFrame, transform },
    };

    const unpromoted = replayHistory([baseline, crop], 1, initialSize, createDependencies()).layers[layerId]!;
    expect(unpromoted.tmpCanvas).toBe(raster);
    expect(unpromoted.bitmap).toBeNull();
    expect(unpromoted.presentationBounds).toBeNull();
    expect(unpromoted.operations).toHaveLength(1);

    for (const promotedLayer of [
      { ...baselineLayer, bitmap: {} as NonNullable<Layer['bitmap']> },
      { ...baselineLayer, presentationBounds: { x: 0, y: 0, width: 100, height: 80 } },
    ]) {
      const replayed = replayHistory(
        [{ ...baseline, documentSource: { ...baseline.documentSource!, layers: { [layerId]: promotedLayer } } }, crop],
        1,
        initialSize,
        createDependencies()
      ).layers[layerId]!;
      expect(replayed.tmpCanvas).toBeNull();
    }
  });

  it('rotates every current layer and updates the crop frame in one history entry', () => {
    const secondId = 'layer-2';
    const secondPos = { x: 180, y: 90, width: 75, height: 45 };
    const nextFrame = { x: 40, y: 30, width: 160, height: 120 };
    const transform = rotationAffineAroundPoint(-Math.PI / 3, {
      x: nextFrame.x + nextFrame.width / 2,
      y: nextFrame.y + nextFrame.height / 2,
    });
    const createLayer = vi.fn((input: Parameters<HistoryReplayDependencies['createLayer']>[0]) => ({
      ...createTestLayer(input.layerId),
      pos: 'pos' in input.source ? input.source.pos : createTestLayer(input.layerId).pos,
    }));
    const dependencies = { ...createDependencies(), createLayer } satisfies HistoryReplayDependencies;
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      {
        id: 'new-layer-2',
        actionName: NEW_LAYER_ACTION,
        layerId: secondId,
        layerSource: { ...layerSource, pos: secondPos },
      },
      {
        id: 'rotated-crop',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        args: { previousFrame: { x: 0, y: 0, ...initialSize }, nextFrame, transform },
      },
    ];

    const result = replayHistory(history, 2, initialSize, dependencies);

    expect(result.documentFrame).toEqual(nextFrame);
    expect(result.layers[layerId]?.operations).toEqual([
      {
        id: 'rotated-crop:layer-1',
        kind: 'affine-transform',
        transform: documentAffineToLayerLocal(transform, layerSource.pos),
        enabled: true,
      },
    ]);
    expect(result.layers[secondId]?.operations).toEqual([
      {
        id: 'rotated-crop:layer-2',
        kind: 'affine-transform',
        transform: documentAffineToLayerLocal(transform, secondPos),
        enabled: true,
      },
    ]);
  });

  it('rejects a singular document transform without changing frame or layer pixels', () => {
    const invalidTransform = { a: 1, b: 0, c: 0, d: 0, e: 0, f: 0 };
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      {
        id: 'bad-document-transform',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        args: {
          previousFrame: { x: 0, y: 0, ...initialSize },
          nextFrame: { x: 10, y: 10, width: 100, height: 80 },
          transform: invalidTransform,
        },
      },
    ];

    const result = replayHistory(history, 1, initialSize, createDependencies());

    expect(result.documentFrame).toEqual({ x: 0, y: 0, ...initialSize });
    expect(result.layers[layerId]?.operations).toEqual([]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ historyId: 'bad-document-transform', code: 'invalid-document-transform' }),
    ]);
  });

  it('replays before the first crop from its recorded previous frame, not the current cropped frame', () => {
    const previousFrame = { x: 40, y: 30, width: 320, height: 240 };
    const nextFrame = { x: 70, y: 55, width: 200, height: 160 };
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      {
        id: 'crop-frame',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        args: { previousFrame, nextFrame },
      },
    ];

    const result = replayHistory(history, 0, initialSize, createDependencies(), nextFrame);

    expect(result.documentFrame).toEqual(previousFrame);
  });

  it('uses the first selection action baseline before it and its next state at or after it', () => {
    const dependencies = createDependencies();
    const previousSelection: Selection = {
      id: 'previous',
      points: [[{ x: 1, y: 2 }]],
      isActive: true,
      pos: { x: 1, y: 2, width: 10, height: 12 },
    };
    const nextSelection: Selection = {
      id: 'next',
      points: [[{ x: 3, y: 4 }]],
      isActive: true,
      pos: { x: 3, y: 4, width: 14, height: 16 },
    };
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      {
        id: 'selection',
        actionName: SELECTION_ACTION,
        layerId,
        args: {
          previousSelectionState: { selections: [previousSelection], activeSelectionId: previousSelection.id },
          nextSelectionState: { selections: [nextSelection], activeSelectionId: nextSelection.id },
        },
      },
    ];

    const beforeSelection = replayHistory(history, 0, initialSize, dependencies);
    const atSelection = replayHistory(history, 1, initialSize, dependencies);

    expect(beforeSelection).toMatchObject({
      selections: [previousSelection],
      activeSelectionId: previousSelection.id,
    });
    expect(atSelection).toMatchObject({ selections: [nextSelection], activeSelectionId: nextSelection.id });
  });

  it('replays a committed selection move back to the pre-move geometry and forward again', () => {
    const dependencies = createDependencies();
    const drawn: Selection = {
      id: 'selection-1',
      points: [
        [
          { x: 1, y: 1 },
          { x: 91, y: 1 },
          { x: 91, y: 91 },
        ],
      ],
      isActive: true,
      pos: { x: 9, y: 9, width: 92, height: 92 },
    };
    const moved: Selection = {
      ...drawn,
      points: [
        [
          { x: 11, y: 6 },
          { x: 101, y: 6 },
          { x: 101, y: 96 },
        ],
      ],
      isActive: true,
      pos: { x: 19, y: 4, width: 92, height: 92 },
      metadata: { movedAtVersion: 1 },
    };
    // The shape a polygon's anchor or body drag now leaves behind: two entries,
    // one per completed gesture, the second replacing the first selection's
    // geometry rather than appending a second selection.
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      {
        id: 'selection-create',
        actionName: SELECTION_ACTION,
        layerId,
        args: {
          previousSelectionState: { selections: [], activeSelectionId: null },
          nextSelectionState: { selections: [drawn], activeSelectionId: drawn.id },
        },
      },
      {
        id: 'selection-move',
        actionName: SELECTION_ACTION,
        layerId,
        args: {
          previousSelectionState: { selections: [drawn], activeSelectionId: drawn.id },
          nextSelectionState: { selections: [moved], activeSelectionId: moved.id },
        },
      },
    ];

    // The user-visible fix: redo after the move returns the pre-move geometry, and
    // undoing that redo puts the move back. A move that appended no history entry
    // could not be undone at all, and redoing it left the moved geometry forever.
    expect(replayHistory(history, 1, initialSize, dependencies)).toMatchObject({
      selections: [drawn],
      activeSelectionId: drawn.id,
    });
    expect(replayHistory(history, 2, initialSize, dependencies)).toMatchObject({
      selections: [moved],
      activeSelectionId: moved.id,
    });
    expect(replayHistory(history, 1, initialSize, dependencies)).toMatchObject({
      selections: [drawn],
      activeSelectionId: drawn.id,
    });
  });

  it('replays document-frame crops without changing layer world geometry or sources', () => {
    const dependencies = createDependencies();
    const baselineLayer = createTestLayer(layerId);
    const baselineFrame = { x: 0, y: 0, width: 400, height: 300 } as const;
    const croppedFrame = { x: 40, y: 25, width: 200, height: 120 } as const;
    const history: HistoryItem[] = [
      {
        id: 'baseline',
        actionName: 'open document',
        layerId,
        documentSource: { layers: { [layerId]: baselineLayer }, size: initialSize, frame: baselineFrame },
      },
      {
        id: 'crop',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        args: { previousFrame: baselineFrame, nextFrame: croppedFrame },
      },
    ];

    const result = replayHistory(history, 1, initialSize, dependencies);

    expect(result.documentFrame).toEqual(croppedFrame);
    expect(result.totalSize).toEqual({ width: 200, height: 120 });
    expect(result.layers[layerId].pos).toEqual(baselineLayer.pos);
    expect(result.layers[layerId].source).toBe(baselineLayer.source);
  });

  it('ignores disabled document-frame actions', () => {
    const dependencies = createDependencies();
    const baselineFrame = { x: 0, y: 0, width: 400, height: 300 } as const;
    const history: HistoryItem[] = [
      {
        id: 'baseline',
        actionName: 'open document',
        layerId,
        documentSource: { layers: { [layerId]: createTestLayer(layerId) }, size: initialSize, frame: baselineFrame },
      },
      {
        id: 'crop',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        disabled: true,
        args: { nextFrame: { x: 2, y: 3, width: 10, height: 12 } },
      },
    ];

    expect(replayHistory(history, 1, initialSize, dependencies).documentFrame).toEqual(baselineFrame);
  });
});

/**
 * `deriveSetLayerPropertiesEntry` and the branches above encode the same rule
 * twice: once for the durable entry the store publishes, once for the legacy
 * replay that drives undo/redo. Nothing in the type system ties them together,
 * so this suite pins the agreement directly — if either side is edited alone,
 * the layer starts changing on commit and not reverting, and this fails.
 */
describe('layer-property parity between the durable derivation and legacy replay', () => {
  const propertyCases = [
    { label: 'show', actionName: SHOW_LAYER_ACTION, args: { visible: true } },
    { label: 'hide', actionName: HIDE_LAYER_ACTION, args: { visible: false } },
    { label: 'rename', actionName: RENAME_LAYER_ACTION, args: { name: 'Renamed' } },
    { label: 'opacity', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.42 } },
    { label: 'lower opacity', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.25 } },
    { label: 'blend mode', actionName: SET_LAYER_BLEND_MODE_ACTION, args: { blendMode: 'multiply' } },
    { label: 'lock', actionName: LOCK_LAYER_ACTION, args: { locked: true } },
    { label: 'unlock', actionName: UNLOCK_LAYER_ACTION, args: { locked: false } },
  ] as const;

  it.each(propertyCases)(
    'replaying $label changes exactly the property the derivation patched',
    ({ actionName, args }) => {
      const history: HistoryItem[] = [newLayerHistoryItem(), { id: 'property', actionName, layerId, args }];
      const planned = deriveSetLayerPropertiesEntry(history[1]);
      expect(planned).not.toBeNull();

      const replayed = replayHistory(history, history.length - 1, initialSize, createDependencies()).layers[layerId];
      const patch = planned!.operation.patch;
      expect(Object.keys(patch)).toHaveLength(1);
      for (const [property, value] of Object.entries(patch)) {
        expect(replayed[property as keyof Layer]).toEqual(value);
      }
    }
  );

  it('refuses a malformed rename in the derivation, and replay still applies it raw', () => {
    // A documented divergence, not an oversight: the derivation refuses a
    // non-string name, but replay assigns `args.name` unconditionally once the
    // layer exists. That is why the writer falls back to the caller's patch
    // when the derivation refuses — falling back to `{}` would leave the live
    // layer untouched and make undo restore a value it never had.
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      { id: 'bad-rename', actionName: RENAME_LAYER_ACTION, layerId, args: { name: 42 } },
    ];

    expect(deriveSetLayerPropertiesEntry(history[1])).toBeNull();
    expect(replayHistory(history, 1, initialSize, createDependencies()).layers[layerId].name).toBe(42);
  });

  it('reports an invalid opacity history value without changing the layer', () => {
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      { id: 'bad-opacity', actionName: SET_LAYER_OPACITY_ACTION, layerId, args: { opacity: 1.2 } },
    ];

    const result = replayHistory(history, 1, initialSize, createDependencies());

    expect(result.layers[layerId].opacity).toBe(1);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        historyId: 'bad-opacity',
        actionName: SET_LAYER_OPACITY_ACTION,
        code: 'invalid-layer-opacity',
        error: expect.any(TypeError),
      }),
    ]);
  });

  it('reports an invalid blend-mode history value without changing the layer', () => {
    const history: HistoryItem[] = [
      newLayerHistoryItem(),
      { id: 'bad-blend-mode', actionName: SET_LAYER_BLEND_MODE_ACTION, layerId, args: { blendMode: 'destination-in' } },
    ];

    const result = replayHistory(history, 1, initialSize, createDependencies());

    expect(result.layers[layerId].blendMode).toBe('source-over');
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        historyId: 'bad-blend-mode',
        actionName: SET_LAYER_BLEND_MODE_ACTION,
        code: 'invalid-layer-blend-mode',
        error: expect.any(TypeError),
      }),
    ]);
  });

  it('records a property entry for a layer replay cannot find', () => {
    const orphan: HistoryItem = { id: 'orphan', actionName: HIDE_LAYER_ACTION, layerId: 'missing', args: {} };

    expect(deriveSetLayerPropertiesEntry(orphan)).not.toBeNull();
    expect(replayHistory([orphan], 0, initialSize, createDependencies()).layers['missing']).toBeUndefined();
  });
});
