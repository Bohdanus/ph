import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import type { DurableReplayLayer } from '../durable-replay.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { BitmapSource } from '../general-types.ts';
import { operationForTool, UnsupportedHistoryFeatureError } from '../history-adapter.ts';
import { decideDurableAppend, planHistoryAppend } from '../history-append.ts';
import type { DurableDocument, DurableHistoryEntry, DurableLayerSnapshot, DurableOperation } from '../history-model.ts';
import { replayHistory, type HistoryReplayDependencies, type RasterReplayContext } from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import { createHistoryItem } from '../history-utils.ts';
import type { Layer, LayerSource } from '../layer-types.ts';
import { materializeLayer, type MaterializationRequest } from '../materialization.ts';
import type { ToolArgs } from '../tool-types.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { ProcessorVersionError, withProcessorRegistryForTesting } from '../../tools/processorVersions.ts';
import { toolProcessors, type ToolProcessorDefinition } from '../../tools/toolProcessors.ts';

/**
 * A processor at `version`, cloned from a real registry entry so every other property (commit
 * kind, replay kind, validators) is the real one and only the version and the output differ.
 */
function fixture<N extends 'blur' | 'brush'>(name: N, version: number, label: string, seen: string[]) {
  const real = toolProcessors[name] as ToolProcessorDefinition;
  return {
    ...real,
    replay: Object.freeze({ ...real.replay, version }),
    imageProcessor: (params: Parameters<ToolProcessorDefinition['imageProcessor']>[0]) => {
      seen.push(label);
      const bitmap = 'bitmap' in params ? params.bitmap : undefined;
      return () => [bitmap as BitmapSource];
    },
  } as ToolProcessorDefinition;
}

/** The registry a tool has after its algorithm changed once: v2 current, the old v1 retired. */
function movedOn(seen: string[] = []) {
  return {
    current: { blur: fixture('blur', 2, 'blur-v2', seen), brush: fixture('brush', 2, 'brush-v2', seen) },
    retired: {
      blur: { 1: fixture('blur', 1, 'blur-v1', seen) },
      brush: { 1: fixture('brush', 1, 'brush-v1', seen) },
    },
  };
}

const frame: DocumentFrame = { x: 0, y: 0, width: 400, height: 300 };
const blurArgs = { toolName: 'blur', radius: 4 };
const brushArgs = { toolName: 'brush', color: '#123456', size: 4 };

const snapshot: DurableLayerSnapshot = Object.freeze({
  id: 'layer-1',
  name: 'Layer',
  isBedrock: false,
  visible: true,
  opacity: 1,
  fillOpacity: 1,
  locked: false,
  blendMode: 'source-over' as GlobalCompositeOperation,
  order: 0,
  pos: { x: 0, y: 0, width: 100, height: 80 },
  source: Object.freeze({
    kind: 'blank' as const,
    color: '#ffffff',
    opacity: 1,
    size: { width: 100, height: 80 },
    isBedrock: false,
  }),
});

const toolItem = (args: object, extra: Partial<HistoryItem> = {}): HistoryItem => ({
  id: 'item-1',
  actionName: TOOL_ACTION,
  layerId: 'layer-1',
  args,
  ...extra,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a new tool action records the version it was made with', () => {
  it('writes nothing while the processor is at version 1, so existing documents do not change', () => {
    const item = createHistoryItem({ actionName: TOOL_ACTION, layerId: 'layer-1', args: blurArgs });
    expect(Object.hasOwn(item, 'processorVersion')).toBe(false);
  });

  it('snapshots the registry version once it is above 1, from either args shape', () => {
    withProcessorRegistryForTesting(movedOn(), () => {
      const direct = createHistoryItem({ actionName: TOOL_ACTION, layerId: 'layer-1', args: blurArgs });
      const nested = createHistoryItem({ actionName: TOOL_ACTION, layerId: 'layer-1', args: { args: blurArgs } });
      expect(direct.processorVersion).toBe(2);
      expect(nested.processorVersion).toBe(2);
    });
  });

  it('keeps a version the caller supplied, and leaves non-tool actions alone', () => {
    withProcessorRegistryForTesting(movedOn(), () => {
      expect(
        createHistoryItem({ actionName: TOOL_ACTION, layerId: 'layer-1', args: blurArgs, processorVersion: 1 })
          .processorVersion
      ).toBe(1);
      const opened = createHistoryItem({ actionName: OPEN_DOCUMENT_ACTION, layerId: 'layer-1' });
      expect(Object.hasOwn(opened, 'processorVersion')).toBe(false);
    });
  });
});

describe('the adapter keeps an old record on its own version', () => {
  it.each([
    ['filter', blurArgs, (op: DurableOperation) => (op.kind === 'apply-filter' ? op.filter.version : null)],
    [
      'raster processor',
      brushArgs,
      (op: DurableOperation) => (op.kind === 'apply-raster-processor' ? op.version : null),
    ],
  ])('converts a versionless %s to version 1 after the registry moved to 2', (_label, args, versionOf) => {
    withProcessorRegistryForTesting(movedOn(), () => {
      // This is the bug the field exists to prevent: the adapter used to write the registry's
      // version (2) into a record saved while the registry was at 1.
      const operation = operationForTool(toolItem(args), snapshot);
      expect(operation && versionOf(operation)).toBe(1);
    });
  });

  it.each([
    ['filter', blurArgs, (op: DurableOperation) => (op.kind === 'apply-filter' ? op.filter.version : null)],
    [
      'raster processor',
      brushArgs,
      (op: DurableOperation) => (op.kind === 'apply-raster-processor' ? op.version : null),
    ],
  ])('carries the version a new %s recorded', (_label, args, versionOf) => {
    withProcessorRegistryForTesting(movedOn(), () => {
      const operation = operationForTool(toolItem(args, { processorVersion: 2 }), snapshot);
      expect(operation && versionOf(operation)).toBe(2);
    });
  });

  it.each([
    ['0', 0],
    ['-1', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a string', '1'],
    ['null', null],
    ['a version nobody implements', 3],
  ])('refuses %s as an unsupported feature of that entry, not as the newest algorithm', (_label, version) => {
    withProcessorRegistryForTesting(movedOn(), () => {
      const item = toolItem(blurArgs, { processorVersion: version as number });
      expect(() => operationForTool(item, snapshot)).toThrow(UnsupportedHistoryFeatureError);
      try {
        operationForTool(item, snapshot);
      } catch (error) {
        expect((error as UnsupportedHistoryFeatureError).message).toMatch(/processor version|No implementation/);
      }
    });
  });

  it('names a tool with no implementation of any version as unknown, as before', () => {
    withProcessorRegistryForTesting(movedOn(), () => {
      expect(() => operationForTool(toolItem({ toolName: 'no-such-tool' }), snapshot)).toThrow(
        'Unknown processor no-such-tool'
      );
    });
  });

  it('refuses a version held in an accessor, which could answer differently on a second read', () => {
    withProcessorRegistryForTesting(movedOn(), () => {
      const item = toolItem(blurArgs);
      Object.defineProperty(item, 'processorVersion', { enumerable: true, get: () => 1 });
      expect(() => operationForTool(item, snapshot)).toThrow(UnsupportedHistoryFeatureError);
    });
  });
});

describe('the append boundary grades a plan against the entry’s own record', () => {
  const baseline: HistoryItem = { id: 'baseline', actionName: OPEN_DOCUMENT_ACTION, layerId: 'layer-1' };
  const layer: Layer = {
    id: 'layer-1',
    name: 'Layer 1',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: 100, height: 80 },
    presentationBounds: null,
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock: false,
      pos: { x: 0, y: 0, width: 100, height: 80 },
    },
    operations: [],
  };

  const durableBase = {
    documentId: 'versions-doc',
    documentRevision: 0,
    branchRevision: 0,
    durableRevision: 3,
    baseline: {
      frame,
      layers: [],
      selections: { selections: [], activeSelectionId: null },
      activeLayerId: null,
    },
    history: [],
    cursor: -1,
  } as unknown as DurableDocument;

  const planFor = (args: object, extra: Partial<HistoryItem> = {}) =>
    planHistoryAppend({
      item: { actionName: TOOL_ACTION, layerId: 'layer-1', args, ...extra },
      timeline: { entries: [baseline], cursor: 0, branchRevision: 0 },
      currentFrame: frame,
      currentLayer: layer,
      id: 'tool',
    });

  const operationVersion = (entry: DurableHistoryEntry | null | undefined) => {
    const operation = entry?.operation;
    if (operation?.kind === 'apply-filter') return operation.filter.version;
    if (operation?.kind === 'apply-raster-processor') return operation.version;
    return null;
  };

  it('plans the registry version for a new entry, which stamps it', () => {
    withProcessorRegistryForTesting(movedOn(), () => {
      const result = planFor(brushArgs);
      expect(result.diagnostics).toEqual([]);
      expect(result.entry.processorVersion).toBe(2);
      expect(operationVersion(result.durableEntry)).toBe(2);
    });
  });

  it('plans the version an entry recorded, even when the registry has moved on', () => {
    withProcessorRegistryForTesting(movedOn(), () => {
      const result = planFor(brushArgs, { processorVersion: 1 });
      expect(result.diagnostics).toEqual([]);
      expect(operationVersion(result.durableEntry)).toBe(1);
    });
  });

  it.each([
    ['an entry recorded at 1 whose plan was relabelled 2', 1, 2],
    ['an entry recorded at 2 whose plan says 1', 2, 1],
  ])('refuses %s', (_label, recorded, planned) => {
    withProcessorRegistryForTesting(movedOn(), () => {
      const { entry, durableEntry: good } = planFor(blurArgs, { processorVersion: recorded });
      if (!good || good.operation.kind !== 'apply-filter') throw new Error('expected a filter plan');
      const wrong: DurableHistoryEntry = {
        ...good,
        operation: { ...good.operation, filter: { ...good.operation.filter, version: planned } },
      };
      const decision = decideDurableAppend({
        documentId: 'versions-doc',
        base: durableBase,
        prior: { entries: [baseline], cursor: 0, branchRevision: 0 },
        next: { entries: [baseline, entry], cursor: 1, branchRevision: 0 },
        entry,
        planned: wrong,
        documentRevision: 0,
      });
      expect(decision.outcome).toBe('mismatch');
      if (decision.outcome === 'mismatch') {
        expect(decision.reason).toBe('the durable filter version does not match the version the legacy entry recorded');
      }
    });
  });
});

describe('legacy replay uses the implementation each item was recorded with', () => {
  const layerSource = {
    kind: 'blank',
    color: '#ffffff',
    opacity: 1,
    pos: { x: 0, y: 0, width: 400, height: 300 },
  } satisfies LayerSource;

  const makeLayer = (layerId: string): Layer => ({
    id: layerId,
    name: layerId,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { ...layerSource.pos },
    presentationBounds: null,
    operations: [],
  });

  const replay = (history: HistoryItem[]) => {
    const processors: Array<ToolProcessorDefinition | undefined> = [];
    const dependencies: HistoryReplayDependencies = {
      createLayer: ({ layerId }) => makeLayer(layerId),
      applyRasterTool: (layer: Layer, _args: ToolArgs, context: RasterReplayContext) => {
        processors.push(context.processor);
        return layer;
      },
    };
    replayHistory(history, history.length - 1, { width: 400, height: 300 }, dependencies);
    return processors;
  };

  const withNewLayer = (...items: HistoryItem[]): HistoryItem[] => [
    { id: 'new', actionName: NEW_LAYER_ACTION, layerId: 'layer-1', layerSource },
    ...items,
  ];

  it('hands a versionless stroke the retired v1 and a version-2 stroke the current one', () => {
    const seen: string[] = [];
    const registry = movedOn(seen);
    withProcessorRegistryForTesting(registry, () => {
      const used = replay(
        withNewLayer(
          { id: 'old', actionName: TOOL_ACTION, layerId: 'layer-1', args: brushArgs as ToolArgs },
          {
            id: 'new-stroke',
            actionName: TOOL_ACTION,
            layerId: 'layer-1',
            args: brushArgs as ToolArgs,
            processorVersion: 2,
          }
        )
      );
      expect(used).toEqual([registry.retired.brush[1], registry.current.brush]);
    });
  });

  it('fails the replay closed on a version nobody implements, naming the entry', () => {
    withProcessorRegistryForTesting(movedOn(), () => {
      const history = withNewLayer({
        id: 'bad',
        actionName: TOOL_ACTION,
        layerId: 'layer-1',
        args: brushArgs as ToolArgs,
        processorVersion: 9,
      });
      let thrown: unknown;
      try {
        replay(history);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as { name?: string })?.name).toBe('HistoryReplayEntryError');
      expect(((thrown as { cause?: unknown }).cause as ProcessorVersionError).code).toBe('unsupported-version');
    });
  });
});

describe('durable materialization runs each operation on the implementation it recorded', () => {
  const makeRequest = (registry: AssetRegistry): MaterializationRequest => ({
    documentId: 'test-doc',
    baselineAssetGeneration: registry.getDocumentGeneration('test-doc'),
    operationSetRevision: 0,
    assetRegistry: registry,
  });

  const rasterOp = (version: number): DurableOperation =>
    Object.freeze({
      kind: 'apply-raster-processor' as const,
      layerId: 'layer-1',
      processorId: 'blur',
      version,
      args: Object.freeze({ toolName: 'blur', radius: 0 }),
    });

  const layerWith = (...operations: DurableOperation[]): DurableReplayLayer =>
    Object.freeze({ snapshot, operations: Object.freeze(operations) });

  it('mixes v1 and v2 operations in one layer, in order', async () => {
    const seen: string[] = [];
    const registry = new AssetRegistry();
    try {
      await withProcessorRegistryForTesting(movedOn(seen), async () => {
        const materialized = await materializeLayer(
          layerWith(rasterOp(1), rasterOp(2), rasterOp(1)),
          makeRequest(registry)
        );
        materialized.lease.release();
      });
      expect(seen).toEqual(['blur-v1', 'blur-v2', 'blur-v1']);
    } finally {
      registry.shutdown();
    }
  });

  it.each([
    ['a version nobody implements', 3, 'Unsupported raster processor blur v3', 'unsupported-version'],
    ['version 0', 0, 'Unsupported raster processor blur v0', 'invalid-version'],
    ['a fractional version', 1.5, 'Unsupported raster processor blur v1.5', 'invalid-version'],
    ['NaN', Number.NaN, 'Unsupported raster processor blur vNaN', 'invalid-version'],
  ])('refuses %s without running any processor', async (_label, version, message, code) => {
    const seen: string[] = [];
    const registry = new AssetRegistry();
    try {
      await withProcessorRegistryForTesting(movedOn(seen), async () => {
        let thrown: unknown;
        try {
          await materializeLayer(layerWith(rasterOp(version), rasterOp(1)), makeRequest(registry));
        } catch (error) {
          thrown = error;
        }
        expect((thrown as Error).message).toBe(message);
        expect(((thrown as Error).cause as ProcessorVersionError).code).toBe(code);
      });
      // The bad operation comes first, so it is refused before any processor runs.
      expect(seen).toEqual([]);
    } finally {
      registry.shutdown();
    }
  });
});
