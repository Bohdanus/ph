import { SELECTION_ACTION } from '../util/constants.ts';
import type { Point, Selection, SelectionMetadata } from './general-types.ts';
import type { SelectionSnapshot } from './history-model.ts';
import type { HistoryItem } from './history-types.ts';
import { isCanonicalRasterSelectionMask } from '../util/selection-mask.ts';

/**
 * The selection payload carried by a legacy `SELECTION_ACTION` entry. Both the
 * baseline and the per-entry transition are read through this one shape so the
 * legacy replay and the durable conversion cannot disagree about the field
 * names.
 */
export type SelectionHistoryArgs = {
  previousSelectionState?: SelectionSnapshot;
  nextSelectionState?: SelectionSnapshot;
};

function hasOwnDataKeys(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = []
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every((key) => {
      if (typeof key !== 'string' || !allowed.has(key)) return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !!descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
    })
  );
}

function hasFiniteKeys(value: unknown, keys: readonly string[]): boolean {
  return (
    hasOwnDataKeys(value, keys) && keys.every((key) => typeof value[key] === 'number' && Number.isFinite(value[key]))
  );
}

function hasDenseArray<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1 || !keys.includes('length')) return false;
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value') || !isItem(descriptor.value)) return false;
  }
  return keys.every((key) => {
    if (key === 'length') return true;
    if (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key)) return false;
    const index = Number(key);
    return index < value.length && String(index) === key;
  });
}

const SELECTION_SOURCE_TOOLS = [
  'polygonal-lasso',
  'freehand-lasso',
  'feather-magnetic-lasso',
  'magic-wand',
  'quick-selection',
  'rectangular-selection',
] as const;

function isCanonicalMetadata(value: unknown): value is SelectionMetadata {
  if (
    !hasOwnDataKeys(
      value,
      [],
      ['copiedAtVersion', 'movedAtVersion', 'featherRadius', 'antiAlias', 'magneticLasso', 'magicWand']
    )
  ) {
    return false;
  }
  for (const key of ['copiedAtVersion', 'movedAtVersion', 'featherRadius']) {
    const field = value[key];
    if (field !== undefined && (typeof field !== 'number' || !Number.isFinite(field))) return false;
  }
  if (value.antiAlias !== undefined && typeof value.antiAlias !== 'boolean') return false;

  if (Object.hasOwn(value, 'magneticLasso') && value.magneticLasso !== undefined) {
    const settings = value.magneticLasso;
    const numericKeys = ['width', 'contrast', 'frequency', 'snapStrength', 'smoothing', 'pathPointCount'];
    if (
      !hasOwnDataKeys(settings, [...numericKeys, 'antiAlias']) ||
      !numericKeys.every((key) => typeof settings[key] === 'number' && Number.isFinite(settings[key])) ||
      typeof settings.antiAlias !== 'boolean'
    ) {
      return false;
    }
  }

  if (Object.hasOwn(value, 'magicWand') && value.magicWand !== undefined) {
    const settings = value.magicWand;
    const commonNumericKeys = ['tolerance', 'smoothing', 'selectedPixelCount'];
    const hasEdgeCount =
      !!settings &&
      typeof settings === 'object' &&
      !Array.isArray(settings) &&
      Object.hasOwn(settings, 'boundaryEdgeCount');
    const hasLegacyPointCount =
      !!settings &&
      typeof settings === 'object' &&
      !Array.isArray(settings) &&
      Object.hasOwn(settings, 'boundaryPointCount');
    const boundaryCountKey = hasEdgeCount ? 'boundaryEdgeCount' : 'boundaryPointCount';
    const numericKeys = [...commonNumericKeys, boundaryCountKey];
    if (
      hasEdgeCount === hasLegacyPointCount ||
      !hasOwnDataKeys(settings, [...numericKeys, 'seed', 'sampleColor']) ||
      !numericKeys.every((key) => typeof settings[key] === 'number' && Number.isFinite(settings[key])) ||
      !hasFiniteKeys(settings.seed, ['x', 'y']) ||
      !hasFiniteKeys(settings.sampleColor, ['r', 'g', 'b', 'a'])
    ) {
      return false;
    }
  }

  return true;
}

function isCanonicalSelection(value: unknown, requireDrawableContour = true): value is Selection {
  if (
    !hasOwnDataKeys(
      value,
      ['id', 'points', 'isActive', 'pos'],
      ['lifecycle', 'geometry', 'sourceTool', 'metadata', 'rasterMask']
    )
  ) {
    return false;
  }
  const validPoints = hasDenseArray(
    value.points,
    (contour): contour is Selection['points'][number] =>
      Array.isArray(contour) && hasDenseArray(contour, (point): point is Point => hasFiniteKeys(point, ['x', 'y']))
  );
  const validPos = hasFiniteKeys(value.pos, ['x', 'y', 'width', 'height']);
  const pos = value.pos;
  const validRasterMask =
    value.rasterMask === undefined ||
    (isCanonicalRasterSelectionMask(value.rasterMask) &&
      value.geometry === 'polygon' &&
      (value.sourceTool === 'magic-wand' || value.sourceTool === 'quick-selection') &&
      Array.isArray(value.points) &&
      value.points.length === 0 &&
      hasOwnDataKeys(pos, ['x', 'y', 'width', 'height']) &&
      ['x', 'y', 'width', 'height'].every((key) => typeof pos[key] === 'number' && Number.isFinite(pos[key])) &&
      pos.width === value.rasterMask.width &&
      pos.height === value.rasterMask.height);
  const validGeometry =
    value.rasterMask === undefined
      ? !requireDrawableContour ||
        (validPoints &&
          Array.isArray(value.points) &&
          value.points.length > 0 &&
          value.points.every((contour) => Array.isArray(contour) && contour.length >= 3))
      : validRasterMask;

  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.isActive === 'boolean' &&
    (value.lifecycle === undefined || value.lifecycle === 'committed') &&
    (value.geometry === undefined || value.geometry === 'polygon' || value.geometry === 'rectangle') &&
    (value.sourceTool === undefined ||
      (typeof value.sourceTool === 'string' && SELECTION_SOURCE_TOOLS.some((tool) => tool === value.sourceTool))) &&
    validPoints &&
    validPos &&
    validGeometry &&
    (value.metadata === undefined || isCanonicalMetadata(value.metadata))
  );
}

export function isValidSelectionSnapshot(value: unknown): value is SelectionSnapshot {
  if (!hasOwnDataKeys(value, ['selections'], ['activeSelectionId'])) return false;
  if (!hasDenseArray(value.selections, isCanonicalSelection)) return false;
  return (
    (value.activeSelectionId === undefined ||
      value.activeSelectionId === null ||
      typeof value.activeSelectionId === 'string') &&
    isSelectionSnapshotActiveStateValid(value.selections, value.activeSelectionId)
  );
}

/**
 * Validate the legacy replay shape without imposing the durable writer's
 * drawable-contour requirement. Existing history can contain a one-point or
 * empty selection seeded by a tool gesture; legacy replay preserves that
 * state, so the migration adapter must preserve it too. New durable appends
 * continue to use `isValidSelectionSnapshot` and reject non-drawable vectors.
 */
export function isValidLegacySelectionSnapshot(value: unknown): value is SelectionSnapshot {
  if (!hasOwnDataKeys(value, ['selections'], ['activeSelectionId'])) return false;
  if (!hasDenseArray(value.selections, (selection) => isCanonicalSelection(selection, false))) return false;
  return (
    (value.activeSelectionId === undefined ||
      value.activeSelectionId === null ||
      typeof value.activeSelectionId === 'string') &&
    isSelectionSnapshotActiveStateValid(value.selections, value.activeSelectionId)
  );
}

/** Keep the ID used by pixel tools aligned with the `isActive` flag used by the ants renderer. */
export function isSelectionSnapshotActiveStateValid(
  selections: readonly Pick<Selection, 'id' | 'isActive'>[],
  activeSelectionId: unknown
): boolean {
  const identifiers = new Set<string>();
  for (const selection of selections) {
    if (identifiers.has(selection.id)) return false;
    identifiers.add(selection.id);
  }

  const activeSelections = selections.filter((selection) => selection.isActive);
  // Key-absent IDs are legacy snapshots whose older consumers relied on `isActive` alone.
  // A unique active selection can be normalized to its ID when copied into the durable model;
  // multiple active flags have no unambiguous ID and cannot be represented canonically.
  if (activeSelectionId === undefined) return activeSelections.length <= 1;
  if (activeSelectionId === null) return activeSelections.length === 0;
  if (typeof activeSelectionId !== 'string' || activeSelectionId.length === 0) return false;

  return (
    activeSelections.length === 1 &&
    activeSelections[0]?.id === activeSelectionId &&
    selections.some((selection) => selection.id === activeSelectionId)
  );
}

/** Resolve a legacy snapshot's missing active ID without contradicting its `isActive` flag. */
export function activeSelectionIdFromSnapshot(
  selections: readonly Pick<Selection, 'id' | 'isActive'>[],
  activeSelectionId: unknown
): string | null {
  if (activeSelectionId === null) return null;
  if (typeof activeSelectionId === 'string') return activeSelectionId;
  if (activeSelectionId !== undefined) return null;
  const activeSelections = selections.filter((selection) => selection.isActive);
  return activeSelections.length === 1 ? activeSelections[0]!.id : null;
}

export function cloneSelection(selection: Selection): Selection {
  return {
    ...selection,
    points: selection.points.map((contour) => contour.map((point) => ({ ...point }))),
    ...(selection.rasterMask ? { rasterMask: { ...selection.rasterMask } } : {}),
    pos: { ...selection.pos },
    ...(selection.metadata ? { metadata: JSON.parse(JSON.stringify(selection.metadata)) } : {}),
  };
}

/**
 * The shared owner of the selection baseline rule, and the clone both replay
 * paths use to keep a selection snapshot off the legacy history args.
 *
 * `points`, `pos`, `metadata`, and the mask object are copied and the wrapper and the
 * selections array are frozen, so nothing returned here aliases the array it
 * was given. The `Selection` elements and their nested objects are copied but
 * not frozen; the durable model deep-freezes those itself when it clones an
 * operation.
 */
export function selectionSnapshot(
  selections: readonly Selection[] = [],
  activeSelectionId?: string | null
): SelectionSnapshot {
  const activeSelections = selections.filter((selection) => selection.isActive);
  if (activeSelectionId === undefined && activeSelections.length > 1) {
    throw new Error('A selection snapshot without an active ID cannot contain multiple active selections.');
  }
  const normalizedActiveSelectionId = activeSelectionIdFromSnapshot(selections, activeSelectionId);
  return Object.freeze({
    selections: Object.freeze(selections.map(cloneSelection)),
    activeSelectionId: normalizedActiveSelectionId,
  });
}

/**
 * The single derivation of the selection state a legacy timeline starts from.
 *
 * The lookup is deliberately unbounded. A selection can exist before its first
 * history entry, so the first enabled `SELECTION_ACTION` entry's
 * `previousSelectionState` is the default baseline witness; bounding this at a
 * replay target would make undoing a tool-switch deselect a silent visual no-op.
 * Disabled transitions immediately before that action are rewound only while
 * their snapshots form an exact state chain, preventing a disabled creation from
 * leaking into an earlier cursor while preserving unrecorded gesture changes.
 * The durable baseline uses the same lookup so both replay paths agree.
 */
export function deriveSelectionBaseline(history: readonly HistoryItem[]): SelectionSnapshot {
  const isSelectionAction = (item: HistoryItem): boolean => {
    const actionName = Object.getOwnPropertyDescriptor(item, 'actionName');
    return (
      actionName?.enumerable === true && Object.hasOwn(actionName, 'value') && actionName.value === SELECTION_ACTION
    );
  };
  const isEnabled = (item: HistoryItem): boolean => {
    const disabled = Object.getOwnPropertyDescriptor(item, 'disabled');
    return (
      disabled === undefined || (disabled.enumerable === true && Object.hasOwn(disabled, 'value') && !disabled.value)
    );
  };
  const firstEnabledIndex = history.findIndex((item) => isSelectionAction(item) && isEnabled(item));
  // If every selection action is disabled, use the first action only when it
  // has a complete before/after pair. Older incomplete records are not enough
  // evidence to seed state and remain ignored by replay.
  const baselineIndex = firstEnabledIndex < 0 ? history.findIndex(isSelectionAction) : firstEnabledIndex;
  const first = baselineIndex < 0 ? undefined : history[baselineIndex];
  const argsDescriptor = first ? Object.getOwnPropertyDescriptor(first, 'args') : undefined;
  const args = argsDescriptor?.enumerable && Object.hasOwn(argsDescriptor, 'value') ? argsDescriptor.value : undefined;
  const previousDescriptor = args ? Object.getOwnPropertyDescriptor(args, 'previousSelectionState') : undefined;
  const previous =
    previousDescriptor?.enumerable && Object.hasOwn(previousDescriptor, 'value') ? previousDescriptor.value : undefined;
  const nextDescriptor = args ? Object.getOwnPropertyDescriptor(args, 'nextSelectionState') : undefined;
  const next = nextDescriptor?.enumerable && Object.hasOwn(nextDescriptor, 'value') ? nextDescriptor.value : undefined;
  if (firstEnabledIndex < 0 && (!isValidLegacySelectionSnapshot(previous) || !isValidLegacySelectionSnapshot(next))) {
    return selectionSnapshot();
  }
  if (previous === undefined || previous === null) return selectionSnapshot();
  if (!isValidLegacySelectionSnapshot(previous)) {
    throw new Error('Legacy selection baseline is not a readable selection snapshot.');
  }
  let baseline = selectionSnapshot(previous.selections, previous.activeSelectionId);

  // An enabled action's previous snapshot can include a selection created by a
  // disabled earlier action. Rewind only across disabled transitions whose
  // recorded `next` exactly feeds the state currently being used as baseline;
  // a mismatch marks an intervening gesture or another unrecorded selection
  // change, for which the enabled action's previous snapshot remains authoritative.
  for (let index = firstEnabledIndex - 1; index >= 0; index -= 1) {
    const item = history[index];
    if (!item || !isSelectionAction(item)) continue;
    const disabled = Object.getOwnPropertyDescriptor(item, 'disabled');
    if (!disabled?.enumerable || !Object.hasOwn(disabled, 'value') || disabled.value !== true) break;

    const itemArgsDescriptor = Object.getOwnPropertyDescriptor(item, 'args');
    const itemArgs =
      itemArgsDescriptor?.enumerable && Object.hasOwn(itemArgsDescriptor, 'value')
        ? itemArgsDescriptor.value
        : undefined;
    const itemPreviousDescriptor = itemArgs
      ? Object.getOwnPropertyDescriptor(itemArgs, 'previousSelectionState')
      : undefined;
    const itemNextDescriptor = itemArgs ? Object.getOwnPropertyDescriptor(itemArgs, 'nextSelectionState') : undefined;
    const itemPrevious =
      itemPreviousDescriptor?.enumerable && Object.hasOwn(itemPreviousDescriptor, 'value')
        ? itemPreviousDescriptor.value
        : undefined;
    const itemNext =
      itemNextDescriptor?.enumerable && Object.hasOwn(itemNextDescriptor, 'value')
        ? itemNextDescriptor.value
        : undefined;
    if (!isValidLegacySelectionSnapshot(itemPrevious) || !isValidLegacySelectionSnapshot(itemNext)) break;

    const nextSnapshot = selectionSnapshot(itemNext.selections, itemNext.activeSelectionId);
    if (!sameSelectionSnapshot(nextSnapshot, baseline)) break;
    baseline = selectionSnapshot(itemPrevious.selections, itemPrevious.activeSelectionId);
  }

  return baseline;
}

function sameSelectionSnapshot(left: SelectionSnapshot, right: SelectionSnapshot): boolean {
  return left.activeSelectionId === right.activeSelectionId && sameSelectionValue(left.selections, right.selections);
}

function sameSelectionValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameSelectionValue(value, right[index]))
    );
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] &&
        sameSelectionValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])
    )
  );
}
