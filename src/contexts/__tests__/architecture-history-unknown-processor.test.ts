/**
 * PEWORK-276: what each history path does with a tool entry whose processor is not the registry's.
 *
 * Five kinds of entry, run through the same three paths:
 *   - a registered pixel operation (the control),
 *   - a RECOGNIZED pixel-free tool (`PIXEL_FREE_TOOLS`: it has no processor and, by design, never
 *     writes a history item),
 *   - a tool name nothing has ever heard of,
 *   - a tool the registry no longer lists but whose old implementation is still kept (retired),
 *   - a recorded processor version nobody implements (0, 2 while the registry is at 1, null).
 * The paths: legacy replay (`replayHistory`), durable conversion (`legacyHistoryToDurable` and the
 * `convertLegacyHistorySafely` wrapper the store uses), and the single-entry append plan
 * (`planHistoryAppend`).
 *
 * BASELINE is what the code does today and is asserted exactly. DESIRED is the wording of the ticket
 * (typed refusal for a truly unknown id, recognized metadata still compatible) and is written as
 * `it.fails`, so it is red the day the code reaches it and the marker is removed by whoever changes
 * the behaviour. Nothing here chooses the policy: it is a matrix for the history owner (PEWORK-89).
 *
 * REACHABILITY, traced in the source: every pixel-free tool's area component states in its header
 * that it dispatches no `TOOL_ACTION` (Eyedropper, Ruler, Color Sampler; Hand, Zoom and Rotate View
 * have no raster commit at all), and no importer builds `HistoryItem[]` from a file: the history
 * array lives in the store, and `convertLegacyHistory*` is called only by the store and the append
 * path on that in-memory array. So an unknown or pixel-free entry can come only from a typed
 * in-process writer; the matrix is the contract for the day one does, not a reported live bug.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import type { DocumentFrame } from '../document-frame.ts';
import { convertLegacyHistorySafely, legacyHistoryToDurable } from '../history-adapter.ts';
import { planHistoryAppend } from '../history-append.ts';
import {
  HistoryReplayEntryError,
  replayHistory,
  type HistoryReplayDependencies,
  type RasterReplayContext,
} from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerSource } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { ProcessorVersionError, withProcessorRegistryForTesting } from '../../tools/processorVersions.ts';
import { PIXEL_FREE_TOOLS, toolProcessors, type ToolProcessorDefinition } from '../../tools/toolProcessors.ts';

const layerId = 'layer-1';
const frame: DocumentFrame = { x: 0, y: 0, width: 400, height: 300 };
const size = { width: 400, height: 300 };

const brushArgs = { toolName: 'brush', color: '#123456', size: 4 } as unknown as ToolArgs;
const unknownArgs = { toolName: 'nonexistent-tool' } as unknown as ToolArgs;

const blankLayer = (id = layerId): Layer => ({
  id,
  name: 'Layer',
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
});

const baseline: HistoryItem = {
  id: 'baseline',
  actionName: OPEN_DOCUMENT_ACTION,
  layerId,
  documentSource: { layers: { [layerId]: blankLayer() }, size, frame },
};

const tool = (id: string, args: ToolArgs, extra: Partial<HistoryItem> = {}): HistoryItem => ({
  id,
  actionName: TOOL_ACTION,
  layerId,
  args,
  ...extra,
});

/**
 * A tool the registry has dropped, with its version-1 implementation kept in the retired table.
 * The name is one the REAL registry has never had: `withProcessorRegistryForTesting` falls back to
 * the real registry for any name missing from `current`, so removing `brush` from `current` would
 * leave `brush` resolving to its real entry and the retired path would never run (a fallback-only
 * false pass). A name only the retired table knows cannot do that.
 */
const GHOST = 'ghost-brush';
const ghostArgs = { toolName: GHOST, color: '#123456', size: 4 } as unknown as ToolArgs;
const registryWithRetiredGhost = (seen: string[]) => {
  const real = toolProcessors.brush as ToolProcessorDefinition;
  const retired = {
    ...real,
    replay: Object.freeze({ ...real.replay, version: 1 }),
    imageProcessor: (params: Parameters<ToolProcessorDefinition['imageProcessor']>[0]) => {
      seen.push('ghost-v1');
      return real.imageProcessor(params);
    },
  } as ToolProcessorDefinition;
  return { registry: { current: {}, retired: { [GHOST]: { 1: retired } } }, retired };
};

/** Legacy replay of `[new layer, ...items]`: how many strokes reached a processor, or the refusal. */
type Outcome = { kind: 'applied'; strokes: number } | { kind: 'skipped' } | { kind: 'refused'; code: string };
const legacyReplay = (
  ...items: HistoryItem[]
): { outcome: Outcome; entries: number; processors: Array<ToolProcessorDefinition | undefined> } => {
  const layerSource: LayerSource = { kind: 'blank', color: '#ffffff', opacity: 1, pos: { ...blankLayer().pos } };
  let strokes = 0;
  const processors: Array<ToolProcessorDefinition | undefined> = [];
  const dependencies: HistoryReplayDependencies = {
    createLayer: ({ layerId: id }) => blankLayer(id),
    applyRasterTool: (layer: Layer, _args: ToolArgs, context: RasterReplayContext) => {
      strokes += 1;
      processors.push(context.processor);
      return layer;
    },
  };
  const history: HistoryItem[] = [{ id: 'new', actionName: NEW_LAYER_ACTION, layerId, layerSource }, ...items];
  try {
    replayHistory(history, history.length - 1, size, dependencies);
  } catch (error) {
    if (error instanceof HistoryReplayEntryError && error.cause instanceof ProcessorVersionError) {
      return { outcome: { kind: 'refused', code: error.cause.code }, entries: items.length, processors };
    }
    throw error;
  }
  return {
    outcome: strokes > 0 ? { kind: 'applied', strokes } : { kind: 'skipped' },
    entries: items.length,
    processors,
  };
};

/** The unsafe converter keeps going after an entry it cannot convert; the safe one withholds. */
const durable = (registry: AssetRegistry, ...items: HistoryItem[]) => {
  const history = [baseline, ...items];
  const loose = legacyHistoryToDurable(history, { documentId: 'doc', registry });
  const safe = convertLegacyHistorySafely(history, { documentId: 'doc', registry });
  return { loose, safe };
};

afterEach(() => {
  // Every test builds its own registry; nothing is shared between tests.
});

describe('control: a registered pixel operation', () => {
  it('replays, converts and plans in every path', () => {
    expect(legacyReplay(tool('s1', brushArgs))).toMatchObject({ outcome: { kind: 'applied', strokes: 1 }, entries: 1 });
    const registry = new AssetRegistry();
    const { loose, safe } = durable(registry, tool('s1', brushArgs));
    expect(loose.diagnostics).toEqual([]);
    expect(loose.document.history).toHaveLength(1);
    expect(safe.status).toBe('current');
    expect(safe.document?.history).toHaveLength(1);
    registry.shutdown();
  });
});

describe('a recognized pixel-free tool (the metadata-only entry)', () => {
  it.each(PIXEL_FREE_TOOLS)(
    'BASELINE %s: legacy replay SKIPS it; durable conversion REFUSES it as an unknown processor',
    (name) => {
      const args = { toolName: name } as unknown as ToolArgs;

      // Legacy replay: no processor resolves, the entry is skipped, the strokes around it still run.
      expect(legacyReplay(tool('a', brushArgs), tool('pixel-free', args), tool('b', brushArgs))).toMatchObject({
        outcome: { kind: 'applied', strokes: 2 },
        entries: 3,
      });
      expect(legacyReplay(tool('pixel-free', args)).outcome).toEqual({ kind: 'skipped' });

      // Durable conversion: the same entry is an `unsupported-history-feature` diagnostic whose message
      // names an unknown processor.
      const registry = new AssetRegistry();
      const { loose, safe } = durable(registry, tool('pixel-free', args));
      expect(loose.diagnostics).toHaveLength(1);
      expect(loose.diagnostics[0]).toMatchObject({
        historyId: 'pixel-free',
        severity: 'error',
        code: 'unsupported-history-feature',
      });
      expect(loose.diagnostics[0]?.message).toBe(`Unknown processor ${name}`);
      expect(loose.document.history).toHaveLength(0);
      // The safe converter the store uses withholds the document, so the legacy path stays in charge.
      expect(safe.status).toBe('partial');
      expect(safe.document).toBeNull();
      registry.shutdown();
    }
  );

  it('BASELINE: the append plan refuses it too, and plans no durable entry', () => {
    const plan = planHistoryAppend({
      item: { actionName: TOOL_ACTION, layerId, args: { toolName: 'eyedropper' } as unknown as ToolArgs },
      timeline: { entries: [baseline], cursor: 0, branchRevision: 0 },
      currentFrame: frame,
      currentLayer: blankLayer(),
      id: 'pixel-free',
    });
    expect(plan.durableEntry).toBeNull();
    expect(plan.diagnostics.map((d) => d.code)).toEqual(['unsupported-history-feature']);
  });

  // DESIRED, ticket wording "recognized metadata remains compatible": the durable path would treat
  // a pixel-free entry as the legacy path does, a no-op that does not withhold the document.
  it.fails('DESIRED: durable conversion does not withhold the document for a recognized pixel-free entry', () => {
    const registry = new AssetRegistry();
    const { safe } = durable(registry, tool('a', brushArgs), tool('pixel-free', { toolName: 'eyedropper' } as never));
    registry.shutdown();
    expect(safe.status).toBe('current');
  });
});

describe('a tool id nothing has ever heard of', () => {
  it('BASELINE: legacy replay SKIPS it silently and replays the strokes around it', () => {
    expect(legacyReplay(tool('a', brushArgs), tool('unknown', unknownArgs), tool('b', brushArgs))).toMatchObject({
      outcome: { kind: 'applied', strokes: 2 },
      entries: 3,
    });
    expect(legacyReplay(tool('unknown', unknownArgs)).outcome).toEqual({ kind: 'skipped' });
  });

  it('BASELINE: durable conversion refuses it with a typed per-entry diagnostic and withholds the document', () => {
    const registry = new AssetRegistry();
    const { loose, safe } = durable(registry, tool('a', brushArgs), tool('unknown', unknownArgs), tool('b', brushArgs));
    expect(loose.diagnostics).toHaveLength(1);
    expect(loose.diagnostics[0]).toMatchObject({
      historyId: 'unknown',
      severity: 'error',
      code: 'unsupported-history-feature',
    });
    expect(loose.diagnostics[0]?.message).toBe('Unknown processor nonexistent-tool');
    expect(loose.firstErrorIndex).toBeDefined();
    expect(safe.status).toBe('partial');
    expect(safe.document).toBeNull();
    expect(safe.legacyCursorToDurableCursor).toEqual([]);
    registry.shutdown();
  });

  it('BASELINE: the append plan refuses it and plans no durable entry', () => {
    const plan = planHistoryAppend({
      item: { actionName: TOOL_ACTION, layerId, args: unknownArgs },
      timeline: { entries: [baseline], cursor: 0, branchRevision: 0 },
      currentFrame: frame,
      currentLayer: blankLayer(),
      id: 'unknown',
    });
    expect(plan.durableEntry).toBeNull();
    expect(plan.diagnostics.map((d) => d.code)).toEqual(['unsupported-history-feature']);
  });

  // DESIRED, ticket wording "typed refusal for truly unknown where required": legacy replay of a
  // truly unknown id fails closed with a ProcessorVersionError (as it does for an unsupported
  // version) instead of silently dropping the stroke.
  it.fails('DESIRED: legacy replay refuses a truly unknown id with a typed error', () => {
    expect(legacyReplay(tool('unknown', unknownArgs)).outcome).toEqual({ kind: 'refused', code: 'unknown-processor' });
  });
});

describe('a tool the registry dropped but whose old implementation is still kept', () => {
  it('cannot be staged by leaving a real tool out of `current`: it still resolves to its real entry', () => {
    // The guard for the fixture below: this is why the retired case uses a name the registry never had.
    withProcessorRegistryForTesting({ current: {}, retired: {} }, () => {
      expect(legacyReplay(tool('old', brushArgs)).outcome).toEqual({ kind: 'applied', strokes: 1 });
    });
  });

  it('resolves to the retired implementation in legacy replay, and refuses nothing', () => {
    const { registry, retired } = registryWithRetiredGhost([]);
    withProcessorRegistryForTesting(registry, () => {
      const result = legacyReplay(tool('old', ghostArgs));
      expect(result.outcome).toEqual({ kind: 'applied', strokes: 1 });
      // Not merely "something ran": the very object the retired table holds.
      expect(result.processors).toEqual([retired]);
      expect(result.processors[0]).toBe(retired);
    });
  });

  it('is still unknown to every path once the retired implementation is gone too', () => {
    withProcessorRegistryForTesting({ current: {}, retired: {} }, () => {
      expect(legacyReplay(tool('old', ghostArgs)).outcome).toEqual({ kind: 'skipped' });
      const registry = new AssetRegistry();
      const { loose, safe } = durable(registry, tool('old', ghostArgs));
      expect(loose.diagnostics[0]?.message).toBe(`Unknown processor ${GHOST}`);
      expect(safe.status).toBe('partial');
      registry.shutdown();
    });
  });

  it('is converted by the durable adapter on the retired implementation, at version 1 (a versionless record is version 1)', () => {
    withProcessorRegistryForTesting(registryWithRetiredGhost([]).registry, () => {
      const registry = new AssetRegistry();
      const { loose, safe } = durable(registry, tool('old', ghostArgs));
      expect(loose.diagnostics.map((d) => d.message)).toEqual([]);
      expect(safe.status).toBe('current');
      const operation = loose.document.history[0]?.operation;
      expect(operation).toMatchObject({ kind: 'apply-raster-processor', processorId: GHOST, version: 1 });
      registry.shutdown();
    });
  });
});

describe('a recorded processor version nobody implements', () => {
  const versions: ReadonlyArray<readonly [string, unknown, string]> = [
    ['version 0', 0, 'invalid-version'],
    ['null', null, 'invalid-version'],
    ['version 2 while the registry is at 1', 2, 'unsupported-version'],
  ];

  it.each(versions)('BASELINE %s: legacy replay refuses it, closed, with the typed code', (_label, version, code) => {
    const result = legacyReplay(tool('old', brushArgs, { processorVersion: version as number }));
    expect(result.outcome).toEqual({ kind: 'refused', code });
  });

  it.each(versions)(
    'BASELINE %s: durable conversion refuses it per entry and withholds the document',
    (_label, version) => {
      const registry = new AssetRegistry();
      const { loose, safe } = durable(registry, tool('old', brushArgs, { processorVersion: version as number }));
      expect(loose.diagnostics).toHaveLength(1);
      expect(loose.diagnostics[0]).toMatchObject({
        historyId: 'old',
        severity: 'error',
        code: 'unsupported-history-feature',
      });
      expect(safe.status).toBe('partial');
      expect(safe.document).toBeNull();
      registry.shutdown();
    }
  );

  it.each(versions)('BASELINE %s: the append plan refuses it and plans no durable entry', (_label, version) => {
    const plan = planHistoryAppend({
      item: { actionName: TOOL_ACTION, layerId, args: brushArgs, processorVersion: version as number },
      timeline: { entries: [baseline], cursor: 0, branchRevision: 0 },
      currentFrame: frame,
      currentLayer: blankLayer(),
      id: 'old',
    });
    expect(plan.durableEntry).toBeNull();
    expect(plan.diagnostics.map((d) => d.code)).toEqual(['unsupported-history-feature']);
  });
});

describe('no partial publication, and the assets of the document stay retained', () => {
  it('a refused conversion publishes no document, rolls its asset registrations back, and leaves earlier assets alone', () => {
    const registry = new AssetRegistry();
    const bitmap = { width: 2, height: 2, close: () => undefined } as unknown as ImageBitmap;
    const assetId = registry.registerBorrowed('doc', bitmap);
    const generationBefore = registry.getDocumentGeneration('doc');

    const attempt = convertLegacyHistorySafely([baseline, tool('a', brushArgs), tool('bad', unknownArgs)], {
      documentId: 'doc',
      registry,
    });

    expect(attempt.status).toBe('partial');
    expect(attempt.document).toBeNull();
    expect(registry.getRecord(assetId)).toBeDefined();
    expect(registry.getDocumentGeneration('doc')).toBe(generationBefore);
    registry.shutdown();
  });

  it('a clean conversion of the same history WITHOUT the bad entry does reconcile (control for the assertion above)', () => {
    const registry = new AssetRegistry();
    const bitmap = { width: 2, height: 2, close: () => undefined } as unknown as ImageBitmap;
    const assetId = registry.registerBorrowed('doc', bitmap);

    const attempt = convertLegacyHistorySafely([baseline, tool('a', brushArgs)], { documentId: 'doc', registry });

    expect(attempt.status).toBe('current');
    // The document does not reference the pre-registered asset, so a successful publication drops it:
    // that is what makes the refusal case above a real distinction and not a registry that never frees.
    expect(registry.getRecord(assetId)).toBeUndefined();
    registry.shutdown();
  });
});
