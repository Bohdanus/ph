import { describe, expect, it } from 'vitest';

import {
  createMockHistory,
  createMockHistoryItem,
  createSelectionHistoryItem,
} from '../../__tests__/fixtures/history.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { rotationAffineAroundPoint } from '../affine-transform.ts';
import {
  decideDurableAppend,
  deriveReorderLayersEntry,
  durableAppendDiagnostic,
  planHistoryAppend,
  validatePlannedDurableEntry,
  type AppendBoundaryResult,
  type DurableAppendInput,
} from '../history-append.ts';
import {
  deriveSetDocumentFrameEntry,
  deriveSetLayerPropertiesEntry,
  legacyHistoryToDurable,
  sourceToRuntimeLayer,
  toggleDurableEntry,
} from '../history-adapter.ts';
import {
  DURABLE_SCHEMA_VERSION,
  freezeDurableDocument,
  type DurableDocument,
  type DurableHistoryEntry,
  type DurableLayerPropertyPatch,
  type SelectionSnapshot,
} from '../history-model.ts';
import {
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  RENAME_LAYER_ACTION,
  REORDER_ACTION,
  SELECTION_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
  SHOW_LAYER_ACTION,
  TOOL_ACTION,
  UNLOCK_LAYER_ACTION,
  type ActionType,
} from '../../util/constants.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { replayHistory } from '../history-replay.ts';
import { documentFrameSize, type DocumentFrame } from '../document-frame.ts';
import type { Selection } from '../general-types.ts';
import type { LayerId, LayerSource } from '../layer-types.ts';
import { updateHistoryTimeline, type HistoryTimeline } from '../history-timeline.ts';
import type { HistoryItem, NewHistoryItem } from '../history-types.ts';

const baselineFrame: DocumentFrame = { x: 0, y: 0, width: 800, height: 600 };
const croppedFrame: DocumentFrame = { x: 10, y: 20, width: 400, height: 300 };

function selectionState(id: string): SelectionSnapshot {
  return {
    selections: [
      {
        id,
        points: [
          [
            { x: 1, y: 2 },
            { x: 4, y: 2 },
            { x: 4, y: 6 },
          ],
        ],
        isActive: true,
        pos: { x: 1, y: 2, width: 3, height: 4 },
      } satisfies Selection,
    ],
    activeSelectionId: id,
  };
}

const previousSelectionState = selectionState('sel-previous');
const nextSelectionState = selectionState('sel-next');

function createFrameEntry(id: string): DurableHistoryEntry {
  return {
    id,
    schemaVersion: DURABLE_SCHEMA_VERSION,
    enabled: true,
    operation: { kind: 'set-document-frame', previous: baselineFrame, next: croppedFrame },
  };
}

function timeline(entries: HistoryItem[], cursor = entries.length - 1): HistoryTimeline {
  return { entries, cursor, branchRevision: 0 };
}

function cropItem(nextFrame: DocumentFrame = croppedFrame): NewHistoryItem {
  return {
    layerId: 'document',
    actionName: SET_DOCUMENT_FRAME_ACTION,
    args: { previousFrame: baselineFrame, nextFrame },
  };
}

function rotatedCropItem(): NewHistoryItem {
  return {
    ...cropItem(),
    args: {
      previousFrame: baselineFrame,
      nextFrame: croppedFrame,
      transform: rotationAffineAroundPoint(-Math.PI / 4, {
        x: croppedFrame.x + croppedFrame.width / 2,
        y: croppedFrame.y + croppedFrame.height / 2,
      }),
    },
  };
}

function propertyItem(actionName: ActionType, args?: unknown, layerId = 'layer-1'): NewHistoryItem {
  // `unknown` because the malformed shapes under test include a primitive, which
  // the writer's typed signature excludes but a live caller can still produce.
  return { layerId, actionName, ...(args === undefined ? {} : { args: args as object }) };
}

function filterValidationPair(legacyArgs: Record<string, unknown>, plannedArgs = legacyArgs) {
  const entry = createMockHistoryItem({
    id: 'json-validation',
    actionName: TOOL_ACTION,
    layerId: 'layer-1',
    args: legacyArgs,
  });
  const planned = {
    id: entry.id,
    schemaVersion: DURABLE_SCHEMA_VERSION,
    enabled: true,
    operation: {
      kind: 'apply-filter',
      layerId: 'layer-1',
      filter: { toolName: 'blur', version: 1, args: plannedArgs },
    },
  } as unknown as DurableHistoryEntry;
  return { entry, planned };
}

describe('retained filter JSON validation', () => {
  it('accepts structurally equal dense JSON arguments', () => {
    const { entry, planned } = filterValidationPair(
      { toolName: 'blur', radius: 4, samples: [1, { amount: 2 }] },
      { toolName: 'blur', radius: 4, samples: [1, { amount: 2 }] }
    );
    expect(validatePlannedDurableEntry(entry, planned)).toBeNull();
  });

  it.each([
    ['a Date', () => new Date(0)],
    ['a function', () => () => undefined],
    ['NaN', () => Number.NaN],
  ] as const)('rejects identical %s values as non-JSON', (label, makeValue) => {
    const { entry, planned } = filterValidationPair({ toolName: 'blur', value: makeValue() });
    expect(validatePlannedDurableEntry(entry, planned)).toBe(
      label === 'a Date'
        ? 'the legacy history entry is malformed'
        : 'the durable filter arguments do not match the legacy entry'
    );
  });

  it('rejects cyclic values even when both plans carry the same object', () => {
    const legacyArgs: Record<string, unknown> = { toolName: 'blur' };
    legacyArgs.self = legacyArgs;
    const { entry, planned } = filterValidationPair(legacyArgs);
    expect(validatePlannedDurableEntry(entry, planned)).toBe(
      'the durable filter arguments do not match the legacy entry'
    );
  });

  it('does not match an own toString key against an inherited key', () => {
    const { entry, planned } = filterValidationPair(
      { toolName: 'blur', toString: Object.prototype.toString },
      { toolName: 'blur', radius: Object.prototype.toString }
    );
    expect(validatePlannedDurableEntry(entry, planned)).toBe(
      'the durable filter arguments do not match the legacy entry'
    );
  });
});

/**
 * The conversion the plan must agree with. The baseline carries no layer, so a
 * property entry is recorded for an unknown layer: the operation is derived from
 * the item alone, which is exactly the equality under test. The plan's own id is
 * used, so the two entries are comparable without restating it.
 */
function convertedEntryFor(item: HistoryItem): DurableHistoryEntry | undefined {
  const registry = new AssetRegistry();
  try {
    const converted = legacyHistoryToDurable(
      [
        {
          id: 'baseline',
          actionName: OPEN_DOCUMENT_ACTION,
          layerId: 'layer-1',
          documentSource: { layers: {}, size: { width: 800, height: 600 }, frame: baselineFrame },
        },
        item,
      ],
      { documentId: 'parity-doc', registry }
    );

    expect(converted.diagnostics).toEqual([]);
    return converted.document.history.find((candidate) => candidate.id === item.id);
  } finally {
    registry.shutdown();
  }
}

describe('legacy document-source projection parity', () => {
  it('skips a later source-bearing action exactly as legacy replay does', () => {
    const registry = new AssetRegistry();
    try {
      const layerSource: LayerSource = {
        kind: 'blank',
        color: '#ffffff',
        opacity: 1,
        isBedrock: false,
        pos: { x: 10, y: 20, width: 100, height: 80 },
      };
      const openingLayer = sourceToRuntimeLayer('layer-1', layerSource, new Map());
      const openingEntry: HistoryItem = {
        id: 'opening',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'document',
        documentSource: {
          layers: { [openingLayer.id]: openingLayer },
          size: { width: 800, height: 600 },
          frame: baselineFrame,
        },
      };
      const laterEntry: HistoryItem = {
        id: 'later-document-source',
        actionName: RENAME_LAYER_ACTION,
        layerId: 'layer-1',
        args: { name: 'Mutated' },
        documentSource: { layers: {}, size: { width: 400, height: 300 }, frame: croppedFrame },
      };
      const history = [openingEntry, laterEntry];
      const replay = (items: readonly HistoryItem[]) =>
        replayHistory(
          items,
          1,
          { width: 800, height: 600 },
          {
            createLayer: () => {
              throw new Error('unexpected layer creation');
            },
            applyRasterTool: (layer) => layer,
          },
          baselineFrame
        );
      const legacyReplay = replay(history);
      expect(replay([openingEntry, { ...laterEntry, documentSource: undefined }]).layers['layer-1']?.name).toBe(
        'Mutated'
      );

      const converted = legacyHistoryToDurable(history, { documentId: 'source-parity', registry });

      expect(legacyReplay.layers['layer-1']?.name).toBe(openingLayer.name);
      expect(converted.document.baseline.layers[0]?.name).toBe(openingLayer.name);
      expect(converted.document.baseline.frame).toEqual(baselineFrame);
      expect(converted.document.history).toEqual([]);
      expect(converted.legacyCursorToDurableCursor).toEqual([-1, -1]);
      expect(converted.diagnostics).toContainEqual(
        expect.objectContaining({ historyId: laterEntry.id, severity: 'warning', code: 'document-replacement' })
      );
    } finally {
      registry.shutdown();
    }
  });
});

describe('planHistoryAppend: one entry per append', () => {
  it('mints a single entry with a fresh id and the caller args', () => {
    const before = createMockHistory(2).map((entry) => entry.id);

    const result = planHistoryAppend({
      item: cropItem(),
      timeline: timeline(createMockHistory(2)),
      currentFrame: baselineFrame,
    });

    expect(result.entry.actionName).toBe(SET_DOCUMENT_FRAME_ACTION);
    expect(result.entry.layerId).toBe('document');
    expect(before).not.toContain(result.entry.id);
    expect(result.diagnostics).toEqual([]);
  });

  it('preserves a caller-supplied id so the durable entry can share it', () => {
    const result = planHistoryAppend({
      item: cropItem(),
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
      id: 'stable-id',
    });

    expect(result.entry.id).toBe('stable-id');
    expect(result.durableEntry?.id).toBe('stable-id');
  });

  it('refuses a document source on appended entries in planning and supplied-plan validation', () => {
    const item = propertyItem(RENAME_LAYER_ACTION, { name: 'Renamed' });
    const timelineBefore = timeline(createMockHistory(1));
    const canonical = planHistoryAppend({
      item,
      timeline: timelineBefore,
      currentFrame: baselineFrame,
      id: 'document-source-append',
    });
    if (!canonical.durableEntry) throw new Error('expected the source-free property entry to be translated');

    const sourceBearing = planHistoryAppend({
      item: {
        ...item,
        documentSource: { layers: {}, size: { width: 800, height: 600 }, frame: baselineFrame },
      },
      timeline: timelineBefore,
      currentFrame: baselineFrame,
      id: 'document-source-append',
    });

    expect(sourceBearing.durableEntry).toBeNull();
    expect(sourceBearing.diagnostics[0]).toMatchObject({ code: 'document-replacement' });
    expect(validatePlannedDurableEntry(sourceBearing.entry, canonical.durableEntry)).toBe(
      'an appended history entry cannot carry a document replacement'
    );
  });

  it('never mutates the legacy arguments it is given', () => {
    const nextFrame = { ...croppedFrame };
    const result = planHistoryAppend({
      item: cropItem(nextFrame),
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });

    nextFrame.width = 1;

    const args = result.entry.args as { nextFrame: DocumentFrame };
    expect(args.nextFrame.width).toBe(croppedFrame.width);
  });
});

describe('planHistoryAppend: durable translation', () => {
  it('returns the entry the adapter itself would derive, enabled and unfrozen-aliased', () => {
    const result = planHistoryAppend({
      item: cropItem(),
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });

    const expected = deriveSetDocumentFrameEntry(result.entry, baselineFrame);
    expect(result.durableEntry).toEqual(expected);
    expect(result.durableEntry?.enabled).toBe(true);
    expect(result.durableEntry?.operation).toMatchObject({
      kind: 'set-document-frame',
      previous: baselineFrame,
      next: croppedFrame,
    });
  });

  it('plans a rotated crop as one transform-document history operation', () => {
    const result = planHistoryAppend({
      item: rotatedCropItem(),
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });

    expect(result.durableEntry?.operation).toEqual({
      kind: 'transform-document',
      previous: baselineFrame,
      next: croppedFrame,
      transform: (result.entry.args as { transform: unknown }).transform,
    });
    expect(result.durableEntry?.id).toBe(result.entry.id);
    expect(result.diagnostics).toEqual([]);
  });

  it('falls back to the current durable frame when the writer observed none', () => {
    const result = planHistoryAppend({
      item: { layerId: 'document', actionName: SET_DOCUMENT_FRAME_ACTION, args: { nextFrame: croppedFrame } },
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });

    expect(result.durableEntry?.operation).toMatchObject({ previous: baselineFrame });
  });

  it('reports durable-unavailable for an invalid next frame instead of a zero-size entry', () => {
    const result = planHistoryAppend({
      item: cropItem({ x: 0, y: 0, width: 0, height: 0 }),
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });

    expect(result.durableEntry).toBeNull();
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: 'invalid-history-entry',
      severity: 'warning',
      historyId: result.entry.id,
    });
    // The legacy edit still stands: a durable failure never rejects the append.
    expect(result.entry.actionName).toBe(SET_DOCUMENT_FRAME_ACTION);
    expect(result.entry.args).toMatchObject({ nextFrame: { width: 0, height: 0 } });
  });

  it('refuses a frame change that also carries a document replacement', () => {
    const result = planHistoryAppend({
      item: {
        ...cropItem(),
        documentSource: { layers: {}, size: { width: 800, height: 600 } },
      },
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });

    expect(result.durableEntry).toBeNull();
    expect(result.diagnostics[0]).toMatchObject({ code: 'document-replacement' });
  });

  it('reports durable-unavailable for an action with no canonical operation yet', () => {
    const result = planHistoryAppend({
      item: { layerId: 'layer-1', actionName: TOOL_ACTION, args: { toolName: 'blur', radius: 4 } },
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });

    expect(result.durableEntry).toBeNull();
    expect(result.diagnostics[0]).toMatchObject({ code: 'unsupported-history-feature', severity: 'warning' });
    expect(result.diagnostics[0].message).toContain(TOOL_ACTION);
    // No manufactured `unsupported` operation: the durable branch simply has none.
    expect(result.entry.actionName).toBe(TOOL_ACTION);
  });
});

describe('planHistoryAppend: selection translation', () => {
  const plan = (item: NewHistoryItem, currentSelections?: SelectionSnapshot) =>
    planHistoryAppend({
      item,
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
      ...(currentSelections ? { currentSelections } : {}),
    });

  it('translates a well-formed selection change into a set-selection entry', () => {
    const result = plan(createSelectionHistoryItem(previousSelectionState, nextSelectionState));

    expect(result.diagnostics).toEqual([]);
    expect(result.durableEntry).toEqual({
      id: result.entry.id,
      schemaVersion: DURABLE_SCHEMA_VERSION,
      enabled: true,
      provenance: { actionName: SELECTION_ACTION },
      operation: { kind: 'set-selection', before: previousSelectionState, after: nextSelectionState },
    });
  });

  it('preserves a canonical non-drawable legacy before snapshot when clearing selection', () => {
    const legacyBefore: SelectionSnapshot = {
      selections: [
        {
          id: 'legacy-selection',
          points: [],
          isActive: true,
          pos: { x: 1, y: 2, width: 10, height: 12 },
        } as Selection,
      ],
      activeSelectionId: 'legacy-selection',
    };
    const result = plan(
      createSelectionHistoryItem(legacyBefore, { selections: [], activeSelectionId: null }),
      legacyBefore
    );

    expect(result.diagnostics).toEqual([]);
    expect(result.durableEntry?.operation).toMatchObject({
      kind: 'set-selection',
      before: legacyBefore,
      after: { selections: [], activeSelectionId: null },
    });
  });

  it.each([
    ['no contours', [] as Selection['points']],
    [
      'only a short contour',
      [
        [
          { x: 1, y: 2 },
          { x: 4, y: 2 },
        ],
      ] as Selection['points'],
    ],
  ])('does not persist a vector selection with %s', (_label, points) => {
    const current = nextSelectionState.selections[0]!;
    const invalidNextState: SelectionSnapshot = {
      ...nextSelectionState,
      selections: [{ ...current, points }],
    };

    const result = plan(createSelectionHistoryItem(previousSelectionState, invalidNextState), previousSelectionState);

    expect(result.durableEntry).toBeNull();
    expect(result.diagnostics).toMatchObject([
      { code: 'unsupported-history-feature', severity: 'warning', actionName: SELECTION_ACTION },
    ]);
  });

  it('falls back to the tracked current selections when the writer observed no previous state', () => {
    const result = plan(createSelectionHistoryItem(undefined, nextSelectionState), previousSelectionState);

    expect(result.diagnostics).toEqual([]);
    expect(result.durableEntry?.operation).toMatchObject({ kind: 'set-selection', before: previousSelectionState });
  });

  it.each([
    ['an empty object', {}],
    ['a null selections array', { selections: null }],
    ['a bare array', []],
    ['a non-array selections value', { selections: { id: 'sel-next' }, activeSelectionId: 'sel-next' }],
    ['a string', 'selections'],
    ['a number', 7],
  ])('refuses %s as a next selection state instead of fabricating a cleared after', (_label, next) => {
    const result = plan(createSelectionHistoryItem(previousSelectionState, next), previousSelectionState);

    expect(result.durableEntry).toBeNull();
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: 'unsupported-history-feature',
      severity: 'warning',
      historyId: result.entry.id,
      actionName: SELECTION_ACTION,
    });
    expect(result.diagnostics[0].message).toContain('never fabricates a cleared selection');
    // The legacy edit still stands: a durable failure never rejects the append.
    expect(result.entry.actionName).toBe(SELECTION_ACTION);
  });

  it.each([
    ['an absent', undefined],
    ['an explicitly null', null],
  ])('refuses %s next selection state, where the shadow conversion clears instead', (_label, next) => {
    const result = plan(createSelectionHistoryItem(previousSelectionState, next), previousSelectionState);

    // Deliberate asymmetry: the conversion keeps the legacy clear, the boundary
    // has no second authority to stay equal to and reports both shapes.
    expect(result.durableEntry).toBeNull();
    expect(result.diagnostics[0]).toMatchObject({ code: 'unsupported-history-feature', severity: 'warning' });
  });
});

describe('planHistoryAppend: layer-property translation', () => {
  const plan = (item: NewHistoryItem) =>
    planHistoryAppend({
      item,
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });

  it.each([
    { label: 'a show', actionName: SHOW_LAYER_ACTION, args: undefined, patch: { visible: true } },
    { label: 'a hide', actionName: HIDE_LAYER_ACTION, args: undefined, patch: { visible: false } },
    { label: 'a rename', actionName: RENAME_LAYER_ACTION, args: { name: 'Renamed' }, patch: { name: 'Renamed' } },
    { label: 'a rename to an empty name', actionName: RENAME_LAYER_ACTION, args: { name: '' }, patch: { name: '' } },
    {
      label: 'an opacity update',
      actionName: SET_LAYER_OPACITY_ACTION,
      args: { opacity: 0.42 },
      patch: { opacity: 0.42 },
    },
    {
      label: 'a Fill opacity update',
      actionName: SET_LAYER_FILL_OPACITY_ACTION,
      args: { fillOpacity: 0.42 },
      patch: { fillOpacity: 0.42 },
    },
    {
      label: 'a lower opacity update',
      actionName: SET_LAYER_OPACITY_ACTION,
      args: { opacity: 0.25 },
      patch: { opacity: 0.25 },
    },
    {
      label: 'a blend-mode update',
      actionName: SET_LAYER_BLEND_MODE_ACTION,
      args: { blendMode: 'multiply' },
      patch: { blendMode: 'multiply' },
    },
    {
      label: 'a full lock',
      actionName: LOCK_LAYER_ACTION,
      args: { locked: true },
      patch: { locked: true },
    },
    {
      label: 'a full unlock',
      actionName: UNLOCK_LAYER_ACTION,
      args: { locked: false },
      patch: { locked: false },
    },
  ] satisfies ReadonlyArray<{
    label: string;
    actionName: ActionType;
    args?: object;
    patch: DurableLayerPropertyPatch;
  }>)('returns for $label the entry the adapter itself would derive', ({ actionName, args, patch }) => {
    const result = plan(propertyItem(actionName, args));

    expect(result.diagnostics).toEqual([]);
    expect(result.durableEntry).toEqual(deriveSetLayerPropertiesEntry(result.entry));
    expect(result.durableEntry).toEqual({
      id: result.entry.id,
      schemaVersion: DURABLE_SCHEMA_VERSION,
      enabled: true,
      provenance: { actionName },
      operation: { kind: 'set-layer-properties', layerId: 'layer-1', patch },
    });
    const operation = result.durableEntry?.operation;
    const derivedPatch = operation?.kind === 'set-layer-properties' ? operation.patch : null;
    // Frozen at the derivation, so a publisher and the runtime layer that adopts
    // the patch cannot mutate the entry the other one is holding.
    expect(Object.isFrozen(operation)).toBe(true);
    expect(Object.isFrozen(derivedPatch)).toBe(true);
  });

  it('preserves a caller-supplied id so the durable entry can share it', () => {
    const result = planHistoryAppend({
      item: propertyItem(RENAME_LAYER_ACTION, { name: 'Renamed' }),
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
      id: 'stable-rename',
    });

    expect(result.entry.id).toBe('stable-rename');
    expect(result.durableEntry?.id).toBe('stable-rename');
  });

  it.each([
    {
      label: 'a rename',
      actionName: RENAME_LAYER_ACTION,
      args: { name: 'Renamed', visible: false, opacity: 0.25, locked: true },
      patch: { name: 'Renamed' },
    },
    {
      label: 'a hide',
      actionName: HIDE_LAYER_ACTION,
      args: { name: 'Renamed', opacity: 0.25, toolName: 'blur' },
      patch: { visible: false },
    },
  ] satisfies ReadonlyArray<{
    label: string;
    actionName: ActionType;
    args: object;
    patch: DurableLayerPropertyPatch;
  }>)(
    'derives only the action-owned property for $label, never the rest of the args',
    ({ actionName, args, patch }) => {
      const result = plan(propertyItem(actionName, args));

      // A live writer hands the boundary a `Partial<Layer>`, and the runtime layer
      // adopts this patch. Only the property the action owns may survive, or a
      // rename would carry `visible: false` into the durable document and the
      // runtime layer alike.
      const operation = result.durableEntry?.operation;
      expect(operation?.kind === 'set-layer-properties' ? operation.patch : null).toEqual(patch);
      // The legacy entry is the authority for the rest: it keeps every argument.
      expect(result.entry.args).toEqual(args);
    }
  );

  it('derives a patch that cannot be changed through the arguments it was planned from', () => {
    const args = { name: 'Renamed' };
    const result = plan(propertyItem(RENAME_LAYER_ACTION, args));

    args.name = 'Rewritten';

    const operation = result.durableEntry?.operation;
    expect(operation?.kind === 'set-layer-properties' && operation.patch).toEqual({ name: 'Renamed' });
  });

  it.each([
    { label: 'a hide whose args are absent', actionName: HIDE_LAYER_ACTION, args: undefined },
    { label: 'a show whose args are absent', actionName: SHOW_LAYER_ACTION, args: undefined },
    { label: 'a show whose args carry a name', actionName: SHOW_LAYER_ACTION, args: { name: 'Renamed' } },
    { label: 'a hide whose args are a primitive', actionName: HIDE_LAYER_ACTION, args: 42 },
  ] satisfies ReadonlyArray<{ label: string; actionName: ActionType; args?: unknown }>)(
    'translates $label, which never reads a name',
    ({ actionName, args }) => {
      const result = plan(propertyItem(actionName, args));

      expect(result.diagnostics).toEqual([]);
      expect(result.durableEntry).not.toBeNull();
    }
  );

  it.each([
    { label: 'a numeric name', args: { name: 42 } },
    { label: 'a null name', args: { name: null } },
    { label: 'an undefined name', args: { name: undefined } },
    { label: 'a name that is an object', args: { name: { text: 'Renamed' } } },
    { label: 'a name that is an array', args: { name: ['Renamed'] } },
    { label: 'args that carry no name', args: { opacity: 0.5 } },
    { label: 'args that are absent', args: undefined },
    { label: 'args that are a primitive', args: 42 },
  ] satisfies ReadonlyArray<{ label: string; args?: unknown }>)(
    'reports durable-unavailable for a rename with $label instead of deriving a patch',
    ({ args }) => {
      const result = plan(propertyItem(RENAME_LAYER_ACTION, args));

      expect(result.durableEntry).toBeNull();
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]).toMatchObject({
        code: 'invalid-history-entry',
        severity: 'warning',
        historyId: result.entry.id,
        actionName: RENAME_LAYER_ACTION,
      });
      expect(result.diagnostics[0].message).toContain(RENAME_LAYER_ACTION);
      expect(result.diagnostics[0].message).toContain('layer-property');
      // The legacy edit still stands: a durable failure never rejects the append.
      expect(result.entry.actionName).toBe(RENAME_LAYER_ACTION);
      expect(result.entry.args).toEqual(args);
    }
  );

  it.each([
    { label: 'a show', actionName: SHOW_LAYER_ACTION, args: undefined, patch: { visible: true } },
    { label: 'a hide', actionName: HIDE_LAYER_ACTION, args: undefined, patch: { visible: false } },
    { label: 'a rename', actionName: RENAME_LAYER_ACTION, args: { name: 'Renamed' }, patch: { name: 'Renamed' } },
    { label: 'a rename to an empty name', actionName: RENAME_LAYER_ACTION, args: { name: '' }, patch: { name: '' } },
    {
      label: 'a rename carrying other layer fields',
      actionName: RENAME_LAYER_ACTION,
      args: { name: 'Renamed', visible: false, opacity: 0.25 },
      patch: { name: 'Renamed' },
    },
    {
      label: 'a hide for a layer the document does not have',
      actionName: HIDE_LAYER_ACTION,
      args: undefined,
      patch: { visible: false },
    },
  ] satisfies ReadonlyArray<{
    label: string;
    actionName: ActionType;
    args?: object;
    patch: DurableLayerPropertyPatch;
  }>)('plans the same entry the conversion records for $label', ({ actionName, args, patch }) => {
    const result = plan(propertyItem(actionName, args, 'ghost'));

    expect(convertedEntryFor(result.entry)).toEqual(result.durableEntry);
    const operation = result.durableEntry?.operation;
    expect(operation?.kind === 'set-layer-properties' ? operation.patch : null).toEqual(patch);
  });

  it.each([
    { label: 'a numeric name', args: { name: 42 } },
    { label: 'a name that is an object', args: { name: { text: 'Renamed' } } },
    { label: 'args that carry no name', args: { opacity: 0.5 } },
    { label: 'args that are absent', args: undefined },
  ] satisfies ReadonlyArray<{ label: string; args?: object }>)(
    'refuses a rename with $label exactly where the conversion records nothing',
    ({ args }) => {
      const result = plan(propertyItem(RENAME_LAYER_ACTION, args));

      expect(result.durableEntry).toBeNull();
      expect(convertedEntryFor(result.entry)).toBeUndefined();
    }
  );
});

describe('planHistoryAppend: append-point validation', () => {
  it('withholds the durable entry when the timeline already holds the id, and keeps the legacy entry', () => {
    const existing = createMockHistoryItem({ id: 'duplicate-id' });

    const result = planHistoryAppend({
      item: cropItem(),
      timeline: timeline([existing]),
      currentFrame: baselineFrame,
      id: 'duplicate-id',
    });

    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: 'invalid-history-entry',
      severity: 'error',
      historyId: 'duplicate-id',
    });
    expect(result.durableEntry).toBeNull();
    expect(result.entry).toMatchObject({ id: 'duplicate-id', actionName: SET_DOCUMENT_FRAME_ACTION });

    const control = planHistoryAppend({
      item: cropItem(),
      timeline: timeline([createMockHistoryItem({ id: 'other-id' })]),
      currentFrame: baselineFrame,
      id: 'duplicate-id',
    });
    expect(control.diagnostics).toEqual([]);
    expect(control.durableEntry).not.toBeNull();
  });

  it.each([
    ['before the first entry', -1],
    ['past the last entry', 4],
    ['on a fractional index', 1.5],
  ])('reports an append point %s', (_label, cursor) => {
    const result = planHistoryAppend({
      item: cropItem(),
      timeline: timeline(createMockHistory(4), cursor),
      currentFrame: baselineFrame,
    });

    expect(result.diagnostics.some((diagnostic) => diagnostic.code === 'invalid-history-entry')).toBe(true);
    expect(result.entry.actionName).toBe(SET_DOCUMENT_FRAME_ACTION);
  });

  it('accepts cursor zero as the append point for an empty timeline', () => {
    const result = planHistoryAppend({
      item: cropItem(),
      timeline: timeline([], 0),
      currentFrame: baselineFrame,
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.durableEntry?.operation).toMatchObject({ kind: 'set-document-frame', next: croppedFrame });
  });

  it('accumulates a translation diagnostic and a timeline diagnostic', () => {
    const item: NewHistoryItem = { layerId: 'layer-1', actionName: TOOL_ACTION, args: { toolName: 'blur', radius: 4 } };
    const result = planHistoryAppend({
      item,
      timeline: timeline(createMockHistory(1), 9),
      currentFrame: baselineFrame,
    });

    expect(result.diagnostics).toHaveLength(2);
    // The two are still reported independently, so neither cause is silently
    // swallowed by the other.
    expect(result.diagnostics.map((diagnostic) => diagnostic.severity)).toEqual(['warning', 'error']);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      'unsupported-history-feature',
      'invalid-history-entry',
    ]);

    // `durableEntry` is null here for the translation itself — `TOOL_ACTION` has
    // no canonical operation — while the timeline diagnostic is still reported.
    // The control below proves the two diagnostics remain independently observable.
    const control = planHistoryAppend({
      item,
      timeline: timeline(createMockHistory(1)),
      currentFrame: baselineFrame,
    });
    expect(control.durableEntry).toBeNull();
    expect(control.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['unsupported-history-feature']);

    expect(result.durableEntry).toBeNull();
  });

  it('still returns a usable legacy entry when the timeline check fires', () => {
    const existing = createMockHistoryItem({ id: 'duplicate-id' });
    const prior = timeline([existing]);

    const result = planHistoryAppend({
      item: cropItem(),
      timeline: prior,
      currentFrame: baselineFrame,
      id: 'duplicate-id',
    });

    // The planned legacy item is intact and appendable, so the legacy edit is not
    // rejected: this is the property that keeps a withheld durable entry from
    // turning a durable-only failure into a lost edit.
    expect(result.entry).toMatchObject({
      id: 'duplicate-id',
      layerId: 'document',
      actionName: SET_DOCUMENT_FRAME_ACTION,
      args: { previousFrame: baselineFrame, nextFrame: croppedFrame },
    });
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'invalid-history-entry', severity: 'error', historyId: 'duplicate-id' })
    );

    // And the store can still commit it. `updateHistoryTimeline` is the function
    // the store actually calls for this append, so driving it proves the edit
    // lands rather than asserting a hand-built object contains itself.
    //
    // Not driven here: the React wrapper that dispatches `COMMIT_DOCUMENT_EDIT` and
    // reads the result back out of the store. That lives in
    // `useLayer.commit.test.tsx`, which mocks this module, so reproducing the
    // dispatch here would exercise the mock rather than this boundary. What is
    // covered is the real transition plus the real publication decision.
    const next = updateHistoryTimeline(prior, { type: 'append', entry: result.entry });

    // A correct superset of the prior timeline: nothing already committed changed,
    // the planned entry is the new tip, and the cursor and branch revision moved
    // the way the reducer moves them.
    expect(next.entries).toHaveLength(prior.entries.length + 1);
    expect(next.entries[0]).toBe(existing);
    expect(next.entries[1]).toBe(result.entry);
    expect(next.cursor).toBe(next.entries.length - 1);
    expect(next.branchRevision).toBe(prior.branchRevision + 1);
    // The duplicate id is now in the legacy timeline too, which is precisely why
    // the durable side must not be published from a plan for it.
    expect(next.entries.map((entry) => entry.id)).toEqual(['duplicate-id', 'duplicate-id']);
    // The prior timeline is a value the reducer did not touch.
    expect(prior.entries).toEqual([existing]);
    expect(prior.cursor).toBe(0);
    expect(prior.branchRevision).toBe(0);
  });
});

describe('decideDurableAppend', () => {
  const priorEntries = [createMockHistoryItem({ id: 'baseline' })];
  const redoTail = createMockHistoryItem({ id: 'redo-tail' });
  const cropEntry = createMockHistoryItem({
    id: 'crop-1',
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: baselineFrame, nextFrame: croppedFrame },
  });
  const nextEntries = [...priorEntries, cropEntry];
  const prior = { entries: priorEntries, cursor: 0, branchRevision: 0 };
  const next = { entries: nextEntries, cursor: 1, branchRevision: 0 };
  const base = {
    documentId: 'doc-1',
    documentRevision: 4,
    branchRevision: 0,
    durableRevision: 7,
    baseline: {
      frame: baselineFrame,
      layers: [],
      selections: { selections: [], activeSelectionId: null },
      activeLayerId: null,
    },
    history: [createFrameEntry('baseline')],
    cursor: 0,
  } as unknown as DurableDocument;
  const planned = deriveSetDocumentFrameEntry(cropEntry, baselineFrame) as DurableHistoryEntry;

  const decide = (overrides: Partial<DurableAppendInput> = {}) =>
    decideDurableAppend({
      documentId: 'doc-1',
      base,
      prior,
      next,
      entry: cropEntry,
      planned,
      documentRevision: 4,
      ...overrides,
    });

  it('publishes the planned entry onto the current durable document', () => {
    const decision = decide();

    expect(decision.outcome).toBe('published');
    if (decision.outcome !== 'published') return;
    expect(decision.document.history).toHaveLength(2);
    // The base above is hand-built rather than frozen, so this decision takes
    // the full deep clone and identity is not preserved. `adopts the frozen
    // baseline on the publication path` below drives the same decision over a
    // document the store really holds, which is the shape that adopts.
    expect(decision.document.history[1]).toEqual(planned);
    expect(decision.document.history[0]).toEqual(base.history[0]);
    expect(decision.document.cursor).toBe(1);
    expect(decision.document.durableRevision).toBe(8);
    expect(decision.document.documentRevision).toBe(4);
    expect(decision.document.branchRevision).toBe(0);
    expect(decision.document.baseline.frame).toEqual(baselineFrame);
  });

  it('refuses a planned append whose id already exists in the durable document', () => {
    // prior legacy entries do not contain the appended id, but the durable base
    // history does: a collision the legacy duplicate guard cannot see.
    const collidingBase = {
      ...base,
      history: [...base.history, createFrameEntry('crop-1')],
      cursor: 1,
      durableRevision: 8,
    } as unknown as DurableDocument;
    const decision = decide({ base: collidingBase });

    expect(decision.outcome).toBe('preconditions');
    if (decision.outcome !== 'preconditions') return;
    expect(decision.reason).toBe('the appended history entry id already exists in the durable document');
    // The existing publication case is preserved when there is no collision.
    expect(decide().outcome).toBe('published');
  });

  it('adopts the frozen baseline on the publication path', () => {
    // The base the store really holds is the converter's own output, deep-frozen
    // end to end, and the append changes one position and adds one entry. So the
    // publication moves the positions and keeps the content: the inherited entry
    // and the baseline are adopted rather than re-copied, and only the planned
    // entry — which arrives at the boundary shallow-frozen — is copied. Every
    // assertion here fails if the publication goes back to copying the document.
    const frozenBase = freezeDurableDocument(base);
    const decision = decide({ base: frozenBase });

    expect(decision.outcome).toBe('published');
    if (decision.outcome !== 'published') return;
    expect(decision.document.baseline).toBe(frozenBase.baseline);
    expect(decision.document.history[0]).toBe(frozenBase.history[0]);
    expect(decision.document.history[1]).not.toBe(planned);
    expect(decision.document.history[1]).toEqual(planned);
    // The one thing that had to be copied: `deriveSetDocumentFrameEntry` freezes
    // the operation and leaves `previous` and `next` as plain copies.
    const published = decision.document.history[1].operation;
    if (published.kind !== 'set-document-frame') throw new Error(`unexpected operation ${published.kind}`);
    expect(Object.isFrozen(published.next)).toBe(true);
    expect(Object.isFrozen(published.previous)).toBe(true);
    expect(published.next).not.toBe(croppedFrame);
    expect(published.next).toEqual(croppedFrame);
    expect(decision.document.cursor).toBe(1);
    expect(decision.document.durableRevision).toBe(8);
  });

  it.each([
    ['no planned entry', { planned: null }, 'preconditions'],
    ['no durable document', { base: null }, 'preconditions'],
    ['another document', { documentId: 'doc-2' }, 'preconditions'],
    ['another document revision', { documentRevision: 9 }, 'preconditions'],
    ['a branch the base was not built for', { prior: { ...prior, branchRevision: 3 } }, 'preconditions'],
    [
      'an append below the tip',
      {
        prior: { entries: [priorEntries[0], redoTail, redoTail], cursor: 0, branchRevision: 0 },
        next: { entries: [priorEntries[0], redoTail, cropEntry], cursor: 2, branchRevision: 0 },
      },
      'preconditions',
    ],
    ['a truncated timeline', { next: { ...next, entries: [cropEntry] } }, 'preconditions'],
    ['a cursor that is not the tip', { next: { ...next, cursor: 0 } }, 'preconditions'],
    ['an entry other than the planned one', { entry: createMockHistoryItem({ id: 'other' }) }, 'preconditions'],
  ] as const)('falls back without a diagnostic for %s', (_label, overrides, outcome) => {
    const decision = decide(overrides as Partial<DurableAppendInput>);

    expect(decision.outcome).toBe(outcome);
  });

  it.each([
    [
      'a foreign id',
      { ...planned, id: 'elsewhere' },
      'durable entry id elsewhere does not match the legacy entry id crop-1',
    ],
    [
      'a provenance recording a different action than the legacy entry',
      { ...planned, provenance: { actionName: RENAME_LAYER_ACTION } },
      'the durable history provenance does not match the legacy entry',
    ],
    [
      'a crop recorded as a canvas size',
      { ...planned, provenance: { actionName: SET_DOCUMENT_FRAME_ACTION, command: 'canvas-size' } },
      'the durable history provenance does not match the legacy entry',
    ],
    [
      'an unknown frame command',
      { ...planned, provenance: { actionName: SET_DOCUMENT_FRAME_ACTION, command: 'trim' } },
      'the planned durable history operation is missing or malformed',
    ],
    [
      'a crop recorded as an image size',
      { ...planned, provenance: { actionName: SET_DOCUMENT_FRAME_ACTION, command: 'image-size' } },
      'the durable history provenance does not match the legacy entry',
    ],
    [
      'a resampling the legacy entry does not have',
      { ...planned, operation: { ...planned.operation, resample: 'nearest' } },
      'the durable resampling does not match the legacy entry',
    ],
    [
      'an unknown resampling method',
      { ...planned, operation: { ...planned.operation, resample: 'bicubic' } },
      'the durable set-document-frame operation does not have the canonical shape',
    ],
    ['a different schema version', { ...planned, schemaVersion: 99 }, 'durable schema version 99'],
    [
      'a flipped enabled state',
      { ...planned, enabled: false },
      'the durable enabled state does not match the legacy entry',
    ],
    [
      'a different operation kind',
      {
        ...planned,
        operation: {
          kind: 'set-selection',
          before: { selections: [], activeSelectionId: null },
          after: { selections: [], activeSelectionId: null },
        },
      },
      'a document frame change produced a "set-selection" operation',
    ],
    [
      'a rewritten next frame',
      {
        ...planned,
        operation: { kind: 'set-document-frame', previous: baselineFrame, next: { ...croppedFrame, width: 1 } },
      },
      'the durable next frame does not match the legacy entry',
    ],
    [
      'a rewritten previous frame',
      {
        ...planned,
        operation: { kind: 'set-document-frame', previous: { ...baselineFrame, x: 7 }, next: croppedFrame },
      },
      'the durable previous frame does not match the legacy entry',
    ],
  ] as const)('reports a mismatch for %s', (_label, candidate, reason) => {
    const decision = decide({ planned: candidate as DurableHistoryEntry });

    expect(decision.outcome).toBe('mismatch');
    // The reason is the reported contract, so each drift keeps its own string: a
    // converter that answered all six alike would be reporting nothing.
    if (decision.outcome === 'mismatch') expect(decision.reason).toBe(reason);
  });

  it('reports a mismatch for an action with no published translation', () => {
    const toolEntry = createMockHistoryItem({
      id: 'tool-1',
      actionName: TOOL_ACTION,
      layerId: 'layer-1',
      args: { toolName: 'blur', radius: 2 },
    });
    const decision = decide({
      entry: toolEntry,
      next: { entries: [...priorEntries, toolEntry], cursor: 1, branchRevision: 0 },
      planned: {
        id: 'tool-1',
        schemaVersion: 1,
        enabled: true,
        operation: { kind: 'remove-layer', layerId: 'layer-1' },
      } as DurableHistoryEntry,
    });

    expect(decision.outcome).toBe('mismatch');
  });

  it('never lets the durable cursor lead the legacy cursor', () => {
    const decision = decide({
      base: {
        ...base,
        history: [createFrameEntry('baseline'), createFrameEntry('extra')],
      } as unknown as DurableDocument,
    });

    // Two durable entries cannot map to a legacy cursor of 1.
    expect(decision.outcome).toBe('preconditions');
  });

  it('describes the fallback for the caller to report', () => {
    const diagnostic = durableAppendDiagnostic(cropEntry, 'the durable next frame does not match the legacy entry');

    expect(diagnostic).toMatchObject({
      code: 'durable-append-mismatch',
      severity: 'error',
      historyId: 'crop-1',
      actionName: SET_DOCUMENT_FRAME_ACTION,
    });
    expect(diagnostic.message).toContain('rebuilt from the legacy timeline');
  });

  const selectionPlan = planHistoryAppend({
    item: createSelectionHistoryItem(previousSelectionState, nextSelectionState),
    timeline: prior,
    currentFrame: baselineFrame,
    currentSelections: previousSelectionState,
  });
  const plannedSelection = selectionPlan.durableEntry as DurableHistoryEntry;
  const decideSelection = (candidate: DurableHistoryEntry) =>
    decide({
      entry: selectionPlan.entry,
      next: { entries: [...priorEntries, selectionPlan.entry], cursor: 1, branchRevision: 0 },
      planned: candidate,
    });

  it('publishes the planned set-selection entry the boundary itself derived', () => {
    const decision = decideSelection(plannedSelection);

    expect(decision.outcome).toBe('published');
    if (decision.outcome !== 'published') return;
    expect(decision.document.history).toHaveLength(2);
    expect(decision.document.history[1].operation).toEqual({
      kind: 'set-selection',
      before: previousSelectionState,
      after: nextSelectionState,
    });
  });

  it('accepts a key-absent legacy active selection as the append before-state', () => {
    const keylessPrevious = { selections: previousSelectionState.selections } as unknown as SelectionSnapshot;
    const item = createSelectionHistoryItem(keylessPrevious, nextSelectionState);
    const plan = planHistoryAppend({
      item,
      timeline: prior,
      currentFrame: baselineFrame,
      currentSelections: previousSelectionState,
    });
    if (!plan.durableEntry) throw new Error('expected a planned selection append');
    const baseWithActiveSelection = {
      ...base,
      baseline: { ...base.baseline, selections: previousSelectionState },
    } as DurableDocument;

    const decision = decide({
      base: baseWithActiveSelection,
      entry: plan.entry,
      next: { entries: [...priorEntries, plan.entry], cursor: 1, branchRevision: 0 },
      planned: plan.durableEntry,
    });

    expect(decision.outcome).toBe('published');
    if (decision.outcome !== 'published') return;
    expect(decision.document.history[1]?.operation).toMatchObject({
      kind: 'set-selection',
      before: previousSelectionState,
      after: nextSelectionState,
    });
  });

  it('refuses a sparse planned selection list against the dense legacy selection', () => {
    if (plannedSelection.operation.kind !== 'set-selection') throw new Error('expected a selection operation');
    const candidate: DurableHistoryEntry = {
      ...plannedSelection,
      operation: {
        ...plannedSelection.operation,
        after: { ...nextSelectionState, selections: new Array<Selection>(1) },
      },
    };

    const decision = decideSelection(candidate);

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') {
      expect(decision.reason).toBe('the durable next selection state does not match the legacy entry');
    }
  });

  it('refuses a sparse selection snapshot shared by the legacy entry and supplied plan', () => {
    const sparseNext = { ...nextSelectionState, selections: new Array<Selection>(1) };
    const sparsePlan = planHistoryAppend({
      item: createSelectionHistoryItem(previousSelectionState, sparseNext),
      timeline: prior,
      currentFrame: baselineFrame,
      currentSelections: previousSelectionState,
    });
    const legacyArgs = sparsePlan.entry.args as { nextSelectionState?: SelectionSnapshot };
    const sharedSnapshot = legacyArgs.nextSelectionState;
    if (!sharedSnapshot) throw new Error('expected the legacy entry to retain its next selection snapshot');
    const candidate: DurableHistoryEntry = {
      ...plannedSelection,
      id: sparsePlan.entry.id,
      operation: {
        kind: 'set-selection',
        before: previousSelectionState,
        after: sharedSnapshot,
      },
    };
    if (candidate.operation.kind !== 'set-selection') throw new Error('expected a selection operation');
    expect(candidate.operation.after).toBe(sharedSnapshot);

    const decision = decide({
      entry: sparsePlan.entry,
      next: { entries: [...priorEntries, sparsePlan.entry], cursor: 1, branchRevision: 0 },
      planned: candidate,
    });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') {
      expect(decision.reason).toBe('the durable next selection state does not match the legacy entry');
    }
  });

  it('refuses a selection with an executable extra property', () => {
    if (plannedSelection.operation.kind !== 'set-selection') throw new Error('expected a selection operation');
    const selection = { ...nextSelectionState.selections[0], execute: () => undefined };
    const candidate: DurableHistoryEntry = {
      ...plannedSelection,
      operation: {
        ...plannedSelection.operation,
        after: { ...nextSelectionState, selections: [selection] },
      },
    };

    const decision = decideSelection(candidate);

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') {
      expect(decision.reason).toBe('the durable next selection state does not match the legacy entry');
    }
  });

  it('refuses matching array-shaped selection metadata on both sides', () => {
    const legacyNextState = {
      ...nextSelectionState,
      selections: [{ ...nextSelectionState.selections[0], metadata: [] as never }],
    };
    const item: HistoryItem = {
      ...selectionPlan.entry,
      args: { ...(selectionPlan.entry.args as Record<string, unknown>), nextSelectionState: legacyNextState },
    };
    if (plannedSelection.operation.kind !== 'set-selection') throw new Error('expected a selection plan');
    const candidate: DurableHistoryEntry = {
      ...plannedSelection,
      operation: { ...plannedSelection.operation, after: legacyNextState },
    };

    expect(validatePlannedDurableEntry(item, candidate)).toBe(
      'the durable next selection state does not match the legacy entry'
    );
  });

  it('accepts committed selections with an own undefined metadata field', () => {
    const legacyNextState = {
      ...nextSelectionState,
      selections: [{ ...nextSelectionState.selections[0], metadata: undefined }],
    };
    expect(Object.hasOwn(legacyNextState.selections[0], 'metadata')).toBe(true);
    const item = createSelectionHistoryItem(previousSelectionState, legacyNextState);
    const plan = planHistoryAppend({
      item,
      timeline: prior,
      currentFrame: baselineFrame,
      currentSelections: previousSelectionState,
    });
    if (!plan.durableEntry) throw new Error('expected a planned selection operation');

    const decision = decide({
      entry: plan.entry,
      next: { entries: [...priorEntries, plan.entry], cursor: 1, branchRevision: 0 },
      planned: plan.durableEntry,
    });

    expect(decision.outcome).toBe('published');
  });

  it('accepts the legacy Magic Wand boundaryPointCount in a durable selection append', () => {
    const current = nextSelectionState.selections[0]!;
    const legacyNextState: SelectionSnapshot = {
      ...nextSelectionState,
      selections: [
        {
          ...current,
          metadata: {
            magicWand: {
              tolerance: 12,
              smoothing: 1,
              selectedPixelCount: 9,
              boundaryPointCount: 12,
              seed: { x: 2, y: 3 },
              sampleColor: { r: 4, g: 5, b: 6, a: 255 },
            },
          },
        },
      ],
    };
    const item = createSelectionHistoryItem(previousSelectionState, legacyNextState);
    const plan = planHistoryAppend({
      item,
      timeline: prior,
      currentFrame: baselineFrame,
      currentSelections: previousSelectionState,
    });
    if (!plan.durableEntry) throw new Error('expected a planned legacy selection entry');

    const decision = decide({
      entry: plan.entry,
      next: { entries: [...priorEntries, plan.entry], cursor: 1, branchRevision: 0 },
      planned: plan.durableEntry,
    });

    expect(decision.outcome).toBe('published');
  });

  it.each([
    ['rectangle geometry', { geometry: 'rectangle' }],
    ['polygonal-lasso source', { sourceTool: 'polygonal-lasso' }],
  ] as const)('rejects a packed raster mask paired with %s', (_label, mismatch) => {
    const packedSelection = {
      ...nextSelectionState.selections[0]!,
      points: [],
      geometry: 'polygon' as const,
      sourceTool: 'quick-selection' as const,
      pos: { x: 1, y: 2, width: 2, height: 2 },
      rasterMask: { width: 2, height: 2, data: 'AQ==' },
    } satisfies Selection;
    const validNextState: SelectionSnapshot = {
      ...nextSelectionState,
      selections: [packedSelection],
    };
    const validPlan = planHistoryAppend({
      item: createSelectionHistoryItem(previousSelectionState, validNextState),
      timeline: prior,
      currentFrame: baselineFrame,
      currentSelections: previousSelectionState,
    });
    if (!validPlan.durableEntry) throw new Error('expected a valid packed selection plan');

    const malformedNextState: SelectionSnapshot = {
      ...validNextState,
      selections: [{ ...packedSelection, ...mismatch } as Selection],
    };
    const malformedItem = {
      ...validPlan.entry,
      args: {
        ...(validPlan.entry.args as Record<string, unknown>),
        nextSelectionState: malformedNextState,
      },
    };

    expect(validatePlannedDurableEntry(malformedItem, validPlan.durableEntry)).toBe(
      'the durable next selection state does not match the legacy entry'
    );
  });

  it('rejects an accessor-backed legacy selection array without invoking it', () => {
    const item = createSelectionHistoryItem(previousSelectionState, nextSelectionState);
    const plan = planHistoryAppend({
      item,
      timeline: prior,
      currentFrame: baselineFrame,
      currentSelections: previousSelectionState,
    });
    if (!plan.durableEntry) throw new Error('expected a planned selection operation');
    const selectionGetter = vi.fn(() => nextSelectionState.selections[0]);
    const selections = new Array(1);
    Object.defineProperty(selections, '0', { configurable: true, enumerable: true, get: selectionGetter });
    const malformedItem = {
      ...plan.entry,
      args: {
        ...(plan.entry.args as Record<string, unknown>),
        nextSelectionState: { ...nextSelectionState, selections },
      },
    };

    const decision = decide({
      entry: malformedItem,
      next: { entries: [...priorEntries, malformedItem], cursor: 1, branchRevision: 0 },
      planned: plan.durableEntry,
    });

    expect(decision).toMatchObject({ outcome: 'mismatch', reason: 'the legacy history entry is malformed' });
    expect(selectionGetter).not.toHaveBeenCalled();
  });

  it('accepts the defaulted before of a selection item that supplies no previous state', () => {
    const bare = planHistoryAppend({
      item: createSelectionHistoryItem(undefined, nextSelectionState),
      timeline: prior,
      currentFrame: baselineFrame,
      currentSelections: previousSelectionState,
    });

    // `before` is only a baseline, so a boundary default is a legitimate answer
    // where the legacy item never recorded one. Rejecting it would defeat every
    // selection writer that creates history without a previous state.
    const decision = decide({
      entry: bare.entry,
      next: { entries: [...priorEntries, bare.entry], cursor: 1, branchRevision: 0 },
      planned: {
        ...(bare.durableEntry as DurableHistoryEntry),
        operation: { kind: 'set-selection', before: selectionState('defaulted'), after: nextSelectionState },
      },
    });

    expect(decision.outcome).toBe('published');
  });

  it.each([
    [
      'a rewritten next selection state',
      { operation: { kind: 'set-selection', before: previousSelectionState, after: selectionState('rewritten') } },
      'the durable next selection state does not match the legacy entry',
    ],
    [
      'a rewritten previous selection state',
      { operation: { kind: 'set-selection', before: selectionState('rewritten'), after: nextSelectionState } },
      'the durable previous selection state does not match the legacy entry',
    ],
    [
      'a document frame operation',
      { operation: { kind: 'set-document-frame', previous: baselineFrame, next: croppedFrame } },
      'a selection change produced a "set-document-frame" operation',
    ],
  ] as const)('reports a mismatch for a selection entry carrying %s', (_label, replacement, reason) => {
    const decision = decideSelection({ ...plannedSelection, ...replacement });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') expect(decision.reason).toBe(reason);
  });

  it('reports a mismatch for a published selection entry whose legacy item has no next state', () => {
    const bare = planHistoryAppend({
      item: createSelectionHistoryItem(undefined, undefined),
      timeline: prior,
      currentFrame: baselineFrame,
      currentSelections: previousSelectionState,
    });
    // The boundary plans nothing here, so only a foreign publisher can reach the
    // guard that refuses a `set-selection` entry the legacy item never described.
    expect(bare.durableEntry).toBeNull();
    const decision = decide({
      entry: bare.entry,
      next: { entries: [...priorEntries, bare.entry], cursor: 1, branchRevision: 0 },
      planned: {
        id: bare.entry.id,
        schemaVersion: DURABLE_SCHEMA_VERSION,
        enabled: true,
        operation: { kind: 'set-selection', before: previousSelectionState, after: nextSelectionState },
      },
    });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') expect(decision.reason).toBe('a selection change has no next selection state');
  });

  describe('a duplicate-id append, end to end', () => {
    // Duplicate ids are refused both while planning the timeline and at the
    // publication boundary. These cases pin the precondition refusal and ensure
    // conversion retains only the first legacy occurrence.
    const registry = new AssetRegistry();
    const existing = createMockHistoryItem({
      id: 'duplicate-id',
      actionName: RENAME_LAYER_ACTION,
      args: { name: 'Renamed' },
    });
    const duplicatePrior = timeline([existing]);
    const plan = planHistoryAppend({
      item: cropItem(),
      timeline: duplicatePrior,
      currentFrame: baselineFrame,
      id: 'duplicate-id',
    });
    const duplicateNext = updateHistoryTimeline(duplicatePrior, { type: 'append', entry: plan.entry });
    // The durable document the store would actually be holding for that legacy
    // timeline — one entry, the one the single pre-existing legacy item converts
    // to — rather than an unrelated base whose id is 'baseline' and which
    // therefore cannot demonstrate a collision at all.
    const mirror = legacyHistoryToDurable(duplicatePrior.entries, {
      documentId: 'doc-1',
      documentRevision: 4,
      registry,
    }).document;

    it('names the duplicate and withholds the plan that would have been published beside it', () => {
      expect(plan.diagnostics).toContainEqual(
        expect.objectContaining({ code: 'invalid-history-entry', severity: 'error', historyId: 'duplicate-id' })
      );
      expect(plan.durableEntry).toBeNull();
      expect(mirror.history.map((entry) => entry.id)).toEqual(['duplicate-id']);
    });

    it('refuses the publication, keeps the legacy edit, and reconciles on the id the conversion published once', () => {
      expect(duplicateNext.entries.map((entry) => entry.id)).toEqual(['duplicate-id', 'duplicate-id']);
      const decision = decideDurableAppend({
        documentId: 'doc-1',
        base: mirror,
        prior: duplicatePrior,
        next: duplicateNext,
        entry: plan.entry,
        planned: plan.durableEntry,
        documentRevision: 4,
      });

      expect(decision.outcome).toBe('preconditions');
      if (decision.outcome === 'published') return;
      expect(decision.reason).toBe('no durable entry was planned for this append');

      const converted = legacyHistoryToDurable(duplicateNext.entries, { documentId: 'doc-1', registry });
      expect(converted.diagnostics).toContainEqual(
        expect.objectContaining({ historyId: 'duplicate-id', severity: 'error' })
      );
      expect(converted.document.history.map((entry) => entry.id)).toEqual(['duplicate-id']);
      const toggled = toggleDurableEntry(converted.document, 'duplicate-id');
      expect(toggled.history.map((entry) => [entry.operation.kind, entry.enabled])).toEqual([
        ['set-layer-properties', false],
      ]);
    });
  });
});

describe('decideDurableAppend: layer-property entries', () => {
  const priorEntries = [createMockHistoryItem({ id: 'baseline' })];
  const prior = { entries: priorEntries, cursor: 0, branchRevision: 0 };
  const base = {
    documentId: 'doc-1',
    documentRevision: 4,
    branchRevision: 0,
    durableRevision: 7,
    baseline: {
      frame: baselineFrame,
      layers: [],
      selections: { selections: [], activeSelectionId: null },
      activeLayerId: null,
    },
    history: [createFrameEntry('baseline')],
    cursor: 0,
  } as unknown as DurableDocument;

  const decide = (entry: HistoryItem, planned: DurableHistoryEntry | null) =>
    decideDurableAppend({
      documentId: 'doc-1',
      base,
      prior,
      next: { entries: [...priorEntries, entry], cursor: 1, branchRevision: 0 },
      entry,
      planned,
      documentRevision: 4,
    });

  const decidePlan = (plan: AppendBoundaryResult, replacement?: Partial<DurableHistoryEntry>) =>
    decide(
      plan.entry,
      replacement ? { ...(plan.durableEntry as DurableHistoryEntry), ...replacement } : plan.durableEntry
    );

  const renamePlan = planHistoryAppend({
    item: propertyItem(RENAME_LAYER_ACTION, { name: 'Renamed' }),
    timeline: prior,
    currentFrame: baselineFrame,
  });
  const disabledRenameEntry = createMockHistoryItem({
    id: 'rename-disabled',
    actionName: RENAME_LAYER_ACTION,
    layerId: 'layer-1',
    args: { name: 'Renamed' },
    disabled: true,
  });

  it.each([
    { label: 'a show', actionName: SHOW_LAYER_ACTION, args: undefined, patch: { visible: true } },
    { label: 'a hide', actionName: HIDE_LAYER_ACTION, args: undefined, patch: { visible: false } },
    { label: 'a rename', actionName: RENAME_LAYER_ACTION, args: { name: 'Renamed' }, patch: { name: 'Renamed' } },
    {
      label: 'an opacity update',
      actionName: SET_LAYER_OPACITY_ACTION,
      args: { opacity: 0.42 },
      patch: { opacity: 0.42 },
    },
    {
      label: 'a blend-mode update',
      actionName: SET_LAYER_BLEND_MODE_ACTION,
      args: { blendMode: 'multiply' },
      patch: { blendMode: 'multiply' },
    },
    {
      label: 'a lock',
      actionName: LOCK_LAYER_ACTION,
      args: { locked: true },
      patch: { locked: true },
    },
    {
      label: 'an unlock',
      actionName: UNLOCK_LAYER_ACTION,
      args: { locked: false },
      patch: { locked: false },
    },
  ] satisfies ReadonlyArray<{
    label: string;
    actionName: ActionType;
    args?: object;
    patch: DurableLayerPropertyPatch;
  }>)('publishes the planned entry the boundary itself derived for $label', ({ actionName, args, patch }) => {
    const plan = planHistoryAppend({
      item: propertyItem(actionName, args),
      timeline: prior,
      currentFrame: baselineFrame,
    });

    const decision = decidePlan(plan);

    expect(decision.outcome).toBe('published');
    if (decision.outcome !== 'published') return;
    expect(decision.document.history).toHaveLength(2);
    expect(decision.document.history[1]).toEqual(plan.durableEntry);
    expect(decision.document.history[1].operation).toEqual({
      kind: 'set-layer-properties',
      layerId: 'layer-1',
      patch,
    });
    expect(decision.document.cursor).toBe(1);
    expect(decision.document.durableRevision).toBe(8);
  });

  it('reports a mismatch when the planned opacity differs from the legacy entry', () => {
    const opacityPlan = planHistoryAppend({
      item: propertyItem(SET_LAYER_OPACITY_ACTION, { opacity: 0.42 }),
      timeline: prior,
      currentFrame: baselineFrame,
    });

    const decision = decidePlan(opacityPlan, {
      operation: { kind: 'set-layer-properties', layerId: 'layer-1', patch: { opacity: 0.25 } },
    });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') {
      expect(decision.reason).toBe('the durable layer opacity does not match the legacy entry');
    }
  });

  it('reports a mismatch when the planned blend mode differs from the legacy entry', () => {
    const blendModePlan = planHistoryAppend({
      item: propertyItem(SET_LAYER_BLEND_MODE_ACTION, { blendMode: 'multiply' }),
      timeline: prior,
      currentFrame: baselineFrame,
    });

    const decision = decidePlan(blendModePlan, {
      operation: { kind: 'set-layer-properties', layerId: 'layer-1', patch: { blendMode: 'screen' } },
    });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') {
      expect(decision.reason).toBe('the durable layer blend mode does not match the legacy entry');
    }
  });

  it('reports a mismatch when the planned lock state contradicts its action', () => {
    const lockPlan = planHistoryAppend({
      item: propertyItem(LOCK_LAYER_ACTION, { locked: true }),
      timeline: prior,
      currentFrame: baselineFrame,
    });

    const decision = decidePlan(lockPlan, {
      operation: { kind: 'set-layer-properties', layerId: 'layer-1', patch: { locked: false } },
    });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') {
      expect(decision.reason).toBe('the durable layer lock state does not match the legacy entry');
    }
  });

  it('publishes a disabled planned entry for a disabled legacy rename', () => {
    const planned = deriveSetLayerPropertiesEntry(disabledRenameEntry);

    expect(planned?.enabled).toBe(false);
    expect(decide(disabledRenameEntry, planned).outcome).toBe('published');
  });

  it('reports a mismatch when a planned entry claims to be enabled for a disabled legacy rename', () => {
    const decision = decide(disabledRenameEntry, {
      ...(deriveSetLayerPropertiesEntry(disabledRenameEntry) as DurableHistoryEntry),
      enabled: true,
    });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') {
      expect(decision.reason).toBe('the durable enabled state does not match the legacy entry');
    }
  });

  it.each([
    [
      'a rewritten name',
      { operation: { kind: 'set-layer-properties', layerId: 'layer-1', patch: { name: 'Other' } } },
      'the durable layer name does not match the legacy entry',
    ],
    [
      'a second property in a rename patch',
      {
        operation: { kind: 'set-layer-properties', layerId: 'layer-1', patch: { name: 'Renamed', visible: false } },
      },
      'the durable layer-property operation does not match the legacy entry',
    ],
    [
      'a retargeted layer',
      { operation: { kind: 'set-layer-properties', layerId: 'other', patch: { name: 'Renamed' } } },
      'the durable layer id does not match the legacy entry',
    ],
    [
      'a document frame operation',
      { operation: { kind: 'set-document-frame', previous: baselineFrame, next: croppedFrame } },
      'a layer-property change produced a "set-document-frame" operation',
    ],
    [
      'a no-op patch',
      { operation: { kind: 'set-layer-properties', layerId: 'layer-1', patch: {} } },
      'the durable layer-property operation does not match the legacy entry',
    ],
  ] as const)('reports a mismatch for a planned rename carrying %s', (_label, replacement, reason) => {
    const decision = decidePlan(renamePlan, replacement);

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') {
      expect(decision.reason).toBe(reason);
    }
  });

  it('reports a mismatch for a published entry whose legacy rename carries no usable name', () => {
    const plan = planHistoryAppend({
      item: propertyItem(RENAME_LAYER_ACTION, { name: 42 }),
      timeline: prior,
      currentFrame: baselineFrame,
    });

    // The boundary plans nothing here, so only a foreign publisher reaches the
    // guard that refuses a patch the legacy item never described.
    expect(plan.durableEntry).toBeNull();
    const decision = decide(plan.entry, {
      id: plan.entry.id,
      schemaVersion: DURABLE_SCHEMA_VERSION,
      enabled: true,
      operation: { kind: 'set-layer-properties', layerId: 'layer-1', patch: { name: 'Renamed' } },
    });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') expect(decision.reason).toBe('the layer-property value is invalid');
  });

  it('falls back without publishing when nothing was planned for the append', () => {
    const plan = planHistoryAppend({
      item: propertyItem(RENAME_LAYER_ACTION, { name: 42 }),
      timeline: prior,
      currentFrame: baselineFrame,
    });

    expect(decidePlan(plan).outcome).toBe('preconditions');
  });

  it.each([
    ['null', null, 'the planned durable history operation is missing or malformed'],
    ['undefined', undefined, 'the planned durable history operation is missing or malformed'],
    [
      'a set-layer-properties operation without a patch',
      { kind: 'set-layer-properties', layerId: 'layer-1' },
      'the durable layer-property operation does not have the canonical shape',
    ],
  ] as const)('fails closed for %s', (_label, operation, expectedReason) => {
    const malformed = {
      ...(renamePlan.durableEntry as DurableHistoryEntry),
      operation,
    } as unknown as DurableHistoryEntry;
    const decision = decide(renamePlan.entry, malformed);
    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome !== 'mismatch') return;
    expect(decision.reason).toBe(expectedReason);
  });

  it('rejects an accessor-backed operation kind without invoking it', () => {
    const kindGetter = vi.fn(() => 'set-layer-properties');
    const operation = { ...(renamePlan.durableEntry as DurableHistoryEntry).operation };
    Object.defineProperty(operation, 'kind', { configurable: true, enumerable: true, get: kindGetter });
    const malformed = {
      ...(renamePlan.durableEntry as DurableHistoryEntry),
      operation,
    } as unknown as DurableHistoryEntry;

    expect(validatePlannedDurableEntry(renamePlan.entry, malformed)).toBe(
      'the planned durable history operation is missing or malformed'
    );
    const decision = decide(renamePlan.entry, malformed);
    expect(decision).toMatchObject({
      outcome: 'mismatch',
      reason: 'the planned durable history operation is missing or malformed',
    });
    expect(kindGetter).not.toHaveBeenCalled();
  });

  it('rejects extra executable properties on a durable operation', () => {
    const renameBase = renamePlan.durableEntry as DurableHistoryEntry;
    const malformed = {
      ...renameBase,
      operation: { ...renameBase.operation, execute: () => undefined },
    } as unknown as DurableHistoryEntry;

    expect(validatePlannedDurableEntry(renamePlan.entry, malformed)).toBe(
      'the durable layer-property operation does not have the canonical shape'
    );
    expect(decide(renamePlan.entry, malformed)).toMatchObject({
      outcome: 'mismatch',
      reason: 'the durable layer-property operation does not have the canonical shape',
    });
  });

  it('rejects inherited provenance accessors without invoking them', () => {
    const _renameBase = renamePlan.durableEntry as DurableHistoryEntry;
    const provenanceGetter = vi.fn(() => ({ actionName: renamePlan.entry.actionName }));
    const prototype = Object.create(Object.prototype) as object;
    Object.defineProperty(prototype, 'provenance', { configurable: true, get: provenanceGetter });
    const malformed = Object.create(prototype) as Record<string, unknown>;
    Object.defineProperties(malformed, {
      id: { enumerable: true, value: _renameBase.id },
      schemaVersion: { enumerable: true, value: _renameBase.schemaVersion },
      enabled: { enumerable: true, value: _renameBase.enabled },
      operation: { enumerable: true, value: _renameBase.operation },
    });

    expect(validatePlannedDurableEntry(renamePlan.entry, malformed as unknown as DurableHistoryEntry)).toBe(
      'the planned durable history operation is missing or malformed'
    );
    expect(decide(renamePlan.entry, malformed as unknown as DurableHistoryEntry)).toMatchObject({
      outcome: 'mismatch',
      reason: 'the planned durable history operation is missing or malformed',
    });
    expect(provenanceGetter).not.toHaveBeenCalled();
  });
});

/**
 * The reorder decisions. A reorder is the only published action whose
 * correctness depends on the whole layer set rather than on one property of one
 * layer, so it is also the only one the decision has to prove something extra
 * about before it publishes. The store-level behaviour is covered in
 * `StoreContext.reorder.test.tsx`; what is pinned here is that each refusal is
 * reachable, and is a `preconditions` outcome rather than a reported error.
 */
describe('decideDurableAppend: reorder entries', () => {
  const preOrder: LayerId[] = ['bottom', 'middle', 'top'];
  const priorEntries = [createMockHistoryItem({ id: 'baseline' })];
  const base = {
    documentId: 'doc-1',
    documentRevision: 4,
    branchRevision: 0,
    durableRevision: 7,
    baseline: {
      frame: baselineFrame,
      layers: [],
      selections: { selections: [], activeSelectionId: null },
      activeLayerId: null,
    },
    history: [createFrameEntry('baseline')],
    cursor: 0,
  } as unknown as DurableDocument;

  const reorderEntry = (overrides: { id?: string; afterWhichLayerId?: LayerId | null } = {}) => {
    const args: { layerToMoveId: LayerId; afterWhichLayerId?: LayerId | null } =
      'afterWhichLayerId' in overrides
        ? { layerToMoveId: 'bottom', afterWhichLayerId: overrides.afterWhichLayerId }
        : { layerToMoveId: 'bottom', afterWhichLayerId: 'top' };
    return createMockHistoryItem({
      id: overrides.id ?? 'reorder-1',
      actionName: REORDER_ACTION,
      layerId: 'bottom',
      args,
    });
  };

  const decide = (entry: ReturnType<typeof reorderEntry>, overrides: Partial<DurableAppendInput> = {}) => {
    const next = { entries: [...priorEntries, entry], cursor: 1, branchRevision: 0 };
    return decideDurableAppend({
      documentId: 'doc-1',
      base,
      prior: { entries: priorEntries, cursor: 0, branchRevision: 0 },
      next,
      entry,
      planned: deriveReorderLayersEntry(entry, preOrder, { bottom: 0, middle: 1, top: 2 }),
      documentRevision: 4,
      preLayerOrder: preOrder,
      preLayerOrders: { bottom: 0, middle: 1, top: 2 },
      durableLayerOrder: [...preOrder],
      durableLayerOrders: { bottom: 0, middle: 1, top: 2 },
      ...overrides,
    });
  };

  it('publishes a reorder planned from the store order', () => {
    const entry = reorderEntry();
    const decision = decide(entry);

    expect(decision.outcome).toBe('published');
    if (decision.outcome !== 'published') return;
    expect(decision.document.history).toHaveLength(2);
    expect(decision.document.history[1]!.operation).toEqual({
      kind: 'reorder-layers',
      orderByLayerId: { middle: 1, top: 2, bottom: 3 },
    });
    expect(decision.document.history[1]!.id).toBe(entry.id);
    expect(decision.document.durableRevision).toBe(8);
  });

  it.each([
    ['no store order at all', { preLayerOrder: null }],
    ['runtime order values are absent', { preLayerOrders: null }],
    ['durable order values do not match', { durableLayerOrders: { bottom: 0, middle: 1, top: 4 } }],
    ['a durable order that is not supplied', { durableLayerOrder: null }],
    ['a durable order of the wrong length', { durableLayerOrder: ['bottom', 'middle'] }],
    ['a durable order with a layer the store does not hold', { durableLayerOrder: [...preOrder, 'ghost'] }],
    ['a durable order missing a layer the store holds', { durableLayerOrder: ['bottom', 'top'] }],
    // Same length and members but a different sequence: membership alone is
    // insufficient to prove the store and durable pre-states agree.
    [
      'a durable order that is the same set in a different sequence',
      { durableLayerOrder: ['top', 'middle', 'bottom'] },
    ],
  ] as const)('refuses to publish for %s', (_label, overrides) => {
    const decision = decide(reorderEntry(), overrides as Partial<DurableAppendInput>);

    expect(decision.outcome).toBe('preconditions');
  });

  it('refuses a plan whose map disagrees with the store order', () => {
    const entry = reorderEntry();

    // A map that is a valid reorder, of a different reorder. Only the store's
    // own order can tell them apart, which is the whole reason it is supplied.
    const decision = decide(entry, {
      planned: {
        id: entry.id,
        schemaVersion: DURABLE_SCHEMA_VERSION,
        enabled: true,
        operation: { kind: 'reorder-layers', orderByLayerId: { bottom: 0, middle: 1, top: 2 } },
      } as DurableHistoryEntry,
    });

    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome === 'mismatch') expect(decision.reason).toContain('order');
  });

  it.each([
    ['no anchor', undefined, { bottom: -1, middle: 1, top: 2 }],
    ['an explicit null anchor', null, { bottom: -1, middle: 1, top: 2 }],
  ] as const)('plans a move to the bottom for %s', (_label, afterWhichLayerId, expected) => {
    const entry = reorderEntry({ afterWhichLayerId });
    const decision = decide(entry);

    expect(decision.outcome).toBe('published');
    if (decision.outcome !== 'published') return;
    expect(decision.document.history[1]!.operation).toEqual({ kind: 'reorder-layers', orderByLayerId: expected });
  });
});

/**
 * Three guards on what the boundary publishes, each asserted as a REFUSAL.
 *
 * The first two were KNOWN-GAP pins — tests that asserted the boundary's defect on
 * purpose, so a green run was evidence the defect was still there — and the two
 * guards they named are now enforced, so each asserts the refusal and the absence
 * of a publication instead. The third is not a gap: entry-id uniqueness is closed
 * at the plan boundary, so a repeated id reaches this decision as a withheld plan.
 */
describe('decideDurableAppend: publication preconditions at the base boundary', () => {
  const undoneFrame: DocumentFrame = { x: 0, y: 0, width: 640, height: 480 };
  const appendedFrame: DocumentFrame = { x: 0, y: 0, width: 200, height: 150 };
  const zeroFrame: DocumentFrame = { x: 0, y: 0, width: 0, height: 0 };

  const frameEntryAt = (id: string, previous: DocumentFrame, next: DocumentFrame): DurableHistoryEntry => ({
    id,
    schemaVersion: DURABLE_SCHEMA_VERSION,
    enabled: true,
    operation: { kind: 'set-document-frame', previous, next },
  });

  // Typed by the return annotation rather than cast, so a new REQUIRED field on
  // `DurableDocument` is a compile error here instead of a fixture that silently
  // omits it. Nothing in the boundary mutates its base, so the literal needs no
  // freeze to be honest.
  const durableBase = (history: readonly DurableHistoryEntry[], cursor: number): DurableDocument => ({
    documentId: 'doc-1',
    documentRevision: 4,
    branchRevision: 0,
    durableRevision: 7,
    baseline: {
      frame: baselineFrame,
      layers: [],
      selections: { selections: [], activeSelectionId: null },
      activeLayerId: null,
    },
    history,
    cursor,
  });

  const gapPriorEntries = [createMockHistoryItem({ id: 'legacy-0' }), createMockHistoryItem({ id: 'legacy-1' })];
  const gapPrior: HistoryTimeline = {
    entries: gapPriorEntries,
    cursor: gapPriorEntries.length - 1,
    branchRevision: 0,
  };

  const cropEntryWith = (id: string, nextFrame: DocumentFrame) =>
    createMockHistoryItem({
      id,
      actionName: SET_DOCUMENT_FRAME_ACTION,
      layerId: 'document',
      args: { previousFrame: baselineFrame, nextFrame },
    });

  const decideCrop = (base: DurableDocument, entry: HistoryItem, planned: DurableHistoryEntry | null) =>
    decideDurableAppend({
      documentId: 'doc-1',
      base,
      prior: gapPrior,
      next: { entries: [...gapPriorEntries, entry], cursor: gapPriorEntries.length, branchRevision: 0 },
      entry,
      planned,
      documentRevision: 4,
    });

  /** The route the boundary falls back to, run over the same legacy items. */
  const convertedBy = (items: readonly HistoryItem[]) => {
    const registry = new AssetRegistry();
    try {
      return legacyHistoryToDurable(items, { documentId: 'parity-doc', registry, initialFrame: baselineFrame });
    } finally {
      registry.shutdown();
    }
  };

  // The base's OWN cursor. `decideDurableAppend` proves `documentId`, both
  // revisions, the legacy tip, the length delta, the legacy cursor and the entry
  // identity — and the legacy cursor cannot speak for `base.cursor` at all.
  it('refuses to publish onto a base that is not at its own tip, which would apply an undone entry', () => {
    const entry = cropEntryWith('crop-1', appendedFrame);
    const base = durableBase(
      [
        frameEntryAt('baseline-0', baselineFrame, baselineFrame),
        frameEntryAt('undone-crop', baselineFrame, undoneFrame),
      ],
      0
    );

    // The precondition the guard reads: the base's own cursor sits below its own
    // history, so the crop at index 1 is redo-only and the base replays the frame
    // it started with.
    expect(base.cursor).toBe(0);
    expect(base.history).toHaveLength(2);
    expect(replayDurableDocument(base).frame).toEqual(baselineFrame);

    const decision = decideCrop(base, entry, deriveSetDocumentFrameEntry(entry, baselineFrame));

    expect(decision.outcome).toBe('preconditions');
    if (decision.outcome === 'published') return;
    expect(decision.reason).toBe('the durable document is not at the tip of its own history');
    // No document at all: the refusal is the whole outcome, so nothing here can be
    // replayed into a shadow describing a crop the user undid.
    expect(decision).not.toHaveProperty('document');

    // The legacy edit stands and the base is untouched — the boundary never rewrites
    // what it was handed.
    expect(entry.actionName).toBe(SET_DOCUMENT_FRAME_ACTION);
    expect(base.history.map((candidate) => candidate.id)).toEqual(['baseline-0', 'undone-crop']);
    expect(base.cursor).toBe(0);

    // The control: the same plan onto the same history with the cursor moved to its
    // tip publishes, so what the refusal above read is the base's cursor and nothing
    // about the plan.
    const atTip = durableBase(base.history, 1);
    const control = decideCrop(atTip, entry, deriveSetDocumentFrameEntry(entry, baselineFrame));
    expect(control.outcome).toBe('published');
    if (control.outcome !== 'published') return;
    // One step, from the base's own tip: `base.cursor + 1`, which is also
    // `base.history.length`.
    expect(control.document.cursor).toBe(2);
  });

  // The planned `next` re-validated as a DOCUMENT FRAME. The frame branch of
  // `validatePlannedDurableEntry` proves only that `planned.operation.next` equals
  // `args.nextFrame` structurally, so a 0x0 next frame matched a 0x0 legacy arg
  // perfectly well; `isValidDocumentFrame` is now asked as well.
  it('reports a mismatch for a planned frame whose next frame is not a document frame', () => {
    const entry = cropEntryWith('crop-zero', zeroFrame);
    const planned: DurableHistoryEntry = {
      id: entry.id,
      schemaVersion: DURABLE_SCHEMA_VERSION,
      enabled: true,
      operation: { kind: 'set-document-frame', previous: baselineFrame, next: zeroFrame },
    };
    const base = durableBase([frameEntryAt('baseline-0', baselineFrame, baselineFrame)], 0);

    const decision = decideCrop(base, entry, planned);

    // A `mismatch` rather than a refusal, so the store records it, and the reason
    // names the invalid frame itself: the planned next and the legacy arg are
    // EQUAL here, which is precisely why the structural comparison could not see it.
    expect(decision.outcome).toBe('mismatch');
    if (decision.outcome !== 'mismatch') return;
    expect(decision.reason).toBe('the durable next frame is not a document frame');
    // No publication, so no frame is ever replayed and no size is clamped into
    // existence. What the guard removes is that every size the application reads
    // off this frame would be a one-pixel square rather than a degenerate zero.
    expect(decision).not.toHaveProperty('document');
    expect(documentFrameSize(zeroFrame)).toEqual({ width: 1, height: 1 });

    // The same item on the other two routes, so all three now agree. The derivation
    // and the plan boundary already refused it; only the decision used to publish.
    expect(deriveSetDocumentFrameEntry(entry, baselineFrame)).toBeNull();
    const plan = planHistoryAppend({
      item: {
        layerId: 'document',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        args: { previousFrame: baselineFrame, nextFrame: zeroFrame },
      },
      timeline: gapPrior,
      currentFrame: baselineFrame,
    });
    expect(plan.durableEntry).toBeNull();
    const conversion = convertedBy([entry]);
    expect(conversion.document.history.filter((candidate) => candidate.id === entry.id)).toHaveLength(0);
    expect(conversion.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ historyId: entry.id, severity: 'warning' })])
    );
  });

  // Entry-id uniqueness is closed at the plan boundary. The conversion route
  // still reports a repeated id and keeps one durable entry; the decision-level
  // uniqueness guard remains a separate handoff item.
  it('routes a repeated entry id to conversion, so the durable document cannot hold it twice', () => {
    const entry = cropEntryWith('crop-1', appendedFrame);
    const base = durableBase(
      [frameEntryAt('baseline-0', baselineFrame, baselineFrame), frameEntryAt('crop-1', baselineFrame, croppedFrame)],
      1
    );

    const collidingPlan = planHistoryAppend({
      item: {
        layerId: 'document',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        args: { previousFrame: baselineFrame, nextFrame: appendedFrame },
      },
      timeline: { entries: [...gapPriorEntries, entry], cursor: gapPriorEntries.length, branchRevision: 0 },
      currentFrame: baselineFrame,
      id: 'crop-1',
    });
    expect(collidingPlan.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ historyId: 'crop-1', severity: 'error' })])
    );
    expect(collidingPlan.durableEntry).toBeNull();
    expect(collidingPlan.entry).toMatchObject({ id: 'crop-1', actionName: SET_DOCUMENT_FRAME_ACTION });

    const decision = decideCrop(base, collidingPlan.entry, collidingPlan.durableEntry);
    expect(decision.outcome).toBe('preconditions');
    if (decision.outcome === 'published') return;
    expect(decision.reason).toBe('no durable entry was planned for this append');

    const conversion = convertedBy([entry, entry]);
    expect(conversion.document.history.filter((candidate) => candidate.id === 'crop-1')).toHaveLength(1);
    expect(conversion.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ historyId: 'crop-1', severity: 'warning' })])
    );
  });
});
