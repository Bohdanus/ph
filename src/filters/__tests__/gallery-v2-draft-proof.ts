/**
 * PEWORK-2202: isolated V2 Gallery draft contract candidate. Not imported by the editor.
 * The current catalog decides which filters can be drafted; the existing strict reader decides
 * which stored descriptors are valid. Neither the registry nor the History reader is changed.
 */
import {
  FilterContractError,
  filterStackForApply,
  normalizeFilterStackV2,
  readStoredFilterStack,
  type FilterContractErrorCode,
  type FilterStackEntryV2,
  type FilterStackV2,
} from '../filter-contract.ts';
import { FILTER_CATALOG } from '../filter-gallery-catalog.ts';
import { getFilterDefinition, isRegisteredFilterType, type RegisteredFilterType } from '../filter-registry.ts';
import { MAX_FILTER_STACK_LENGTH } from '../filter-stack.ts';

/** Use row identity for edits; a reorder must not remove an entry at a stale array index. */
export type GalleryV2DraftIntent =
  | { kind: 'add'; id: string; type: RegisteredFilterType }
  | { kind: 'remove'; id: string }
  | { kind: 'set-enabled'; id: string; enabled: boolean }
  | { kind: 'move'; id: string; to: number };

type DraftRefusal = Readonly<{
  ok: false;
  reason:
    | 'invalid-stack'
    | 'wrong-version'
    | 'unavailable-filter'
    | 'invalid-intent'
    | 'missing-entry'
    | 'duplicate-id'
    | 'capacity';
  contractCode?: FilterContractErrorCode;
}>;

type DraftResult = Readonly<{ ok: true; draft: FilterStackV2 }> | DraftRefusal;
export type DraftEditResult = Readonly<{ ok: true; draft: FilterStackV2; changed: boolean }> | DraftRefusal;
export type GalleryV2ApplyCandidate = Readonly<{ ok: true; candidate: FilterStackV2 }> | DraftRefusal;

const refused = (reason: DraftRefusal['reason']): DraftRefusal => ({ ok: false, reason });

/** A currently registered sync menu command is not necessarily a Gallery-available filter. */
function isGalleryAvailable(type: unknown): type is RegisteredFilterType {
  return (
    isRegisteredFilterType(type) &&
    FILTER_CATALOG.some((entry) => entry.type === type && entry.available) &&
    (getFilterDefinition(type).execution ?? 'sync') === 'sync'
  );
}

// Only call with a fresh strict-reader snapshot, never with the caller's backing objects.
function freezeDraft(draft: FilterStackV2): FilterStackV2 {
  for (const entry of draft.filters) {
    Object.freeze(entry.params);
    Object.freeze(entry);
  }
  Object.freeze(draft.filters);
  return Object.freeze(draft);
}

/** V2 only. Do not treat lenient normalisation, even of a disabled entry, as a validation gate. */
export function readGalleryV2Draft(input: unknown): DraftResult {
  try {
    const read = readStoredFilterStack(input);
    if (read.version !== 2) return refused('wrong-version');
    if (!read.filters.every(({ type }) => isGalleryAvailable(type))) return refused('unavailable-filter');
    return { ok: true, draft: freezeDraft(read) };
  } catch (error) {
    if (!(error instanceof FilterContractError)) throw error;
    return { ok: false, reason: 'invalid-stack', contractCode: error.code };
  }
}

/** Empty editor-owned draft. Clamp is the current schema default, not a target-resolved receipt. */
export function createGalleryV2Draft(): FilterStackV2 {
  return freezeDraft(normalizeFilterStackV2({ version: 2, filters: [] }));
}

/**
 * Explicit conversion of an UNACCEPTED V1 editor draft, never of a stored History row.
 * First use the strict reader: lenient conversion would otherwise silently drop invalid rows.
 * The stored replay reader remains readStoredFilterStack and preserves the original version.
 */
export function upgradeGalleryV1EditorDraft(input: unknown): DraftResult {
  try {
    const read = readStoredFilterStack(input);
    if (read.version !== 1) return refused('wrong-version');
    return readGalleryV2Draft(normalizeFilterStackV2(read));
  } catch (error) {
    if (!(error instanceof FilterContractError)) throw error;
    return { ok: false, reason: 'invalid-stack', contractCode: error.code };
  }
}

/** Only own, data-valued command fields; no inherited/accessor values or silent extra fields. */
function readCommand(raw: unknown): Record<string, unknown> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== null && proto !== Object.prototype) return null;
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string') return null;
    const field = Object.getOwnPropertyDescriptor(raw, key);
    if (!field || !Object.prototype.hasOwnProperty.call(field, 'value')) return null;
    copy[key] = field.value;
  }
  const expected = {
    add: ['kind', 'id', 'type'],
    remove: ['kind', 'id'],
    'set-enabled': ['kind', 'id', 'enabled'],
    move: ['kind', 'id', 'to'],
  } as const;
  const kind = copy.kind;
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(expected, kind)) return null;
  const fields = expected[kind as keyof typeof expected];
  if (
    Object.keys(copy).length !== fields.length ||
    !fields.every((key) => Object.prototype.hasOwnProperty.call(copy, key))
  )
    return null;
  return copy;
}

/**
 * A refused edit supplies no replacement draft. A valid no-op is explicitly marked unchanged.
 * Every success is detached and frozen, so previously accepted observations stay stable. Whole
 * integer move destinations clamp to the ends, as in the V1 editor; fractional/NaN/unsafe
 * destinations are refused, not coerced into index zero. No raster or publication side effects.
 */
export function editGalleryV2Draft(input: unknown, intent: GalleryV2DraftIntent): DraftEditResult {
  const validated = readGalleryV2Draft(input);
  if (!validated.ok) return validated;
  const { draft } = validated;
  const command = readCommand(intent);
  if (!command || typeof command.id !== 'string' || command.id.length === 0) return refused('invalid-intent');
  const id = command.id;
  const filters = [...draft.filters];
  const index = filters.findIndex((entry) => entry.id === id);
  const unchanged = (): DraftEditResult => ({ ok: true, draft, changed: false });
  const changed = (next: readonly FilterStackEntryV2[]): DraftEditResult => {
    const result = readGalleryV2Draft({ ...draft, filters: next });
    return result.ok ? { ...result, changed: true } : result;
  };

  switch (command.kind) {
    case 'add': {
      if (!isGalleryAvailable(command.type)) return refused('unavailable-filter');
      if (index >= 0) return refused('duplicate-id');
      if (filters.length >= MAX_FILTER_STACK_LENGTH) return refused('capacity');
      // Normalise only one NEW, allowlisted editor intent to its current algo/default parameters.
      // No previously validated row is ever passed through the lenient normaliser here.
      const fresh = normalizeFilterStackV2({
        version: 2,
        edge: draft.edge,
        filters: [{ id, type: command.type, enabled: true }],
      });
      if (fresh.filters.length !== 1 || fresh.filters[0].id !== id) return refused('invalid-intent');
      return changed([...filters, fresh.filters[0]]);
    }
    case 'remove':
      if (index < 0) return refused('missing-entry');
      return changed(filters.filter((entry) => entry.id !== id));
    case 'set-enabled': {
      if (typeof command.enabled !== 'boolean') return refused('invalid-intent');
      if (index < 0) return refused('missing-entry');
      if (filters[index].enabled === command.enabled) return unchanged();
      filters[index] = { ...filters[index], enabled: command.enabled };
      return changed(filters);
    }
    case 'move': {
      const to = command.to;
      if (typeof to !== 'number' || !Number.isSafeInteger(to)) return refused('invalid-intent');
      if (index < 0) return refused('missing-entry');
      const target = Math.max(0, Math.min(filters.length - 1, to));
      if (target === index) return unchanged();
      const [moved] = filters.splice(index, 1);
      filters.splice(target, 0, moved);
      return changed(filters);
    }
    default:
      return refused('invalid-intent');
  }
}

/**
 * Build a fresh Apply candidate (not an acceptance receipt). Only at this boundary does the
 * existing contract resolve the edge for a target and upgrade algorithms for a fresh Apply.
 * The strict, allowlisted draft is checked first and again after normalisation. A stored replay
 * must NEVER call this function. The shared editor authority owns submission and acceptance.
 */
export function prepareGalleryV2Apply(
  input: unknown,
  layer: Parameters<typeof filterStackForApply>[1]
): GalleryV2ApplyCandidate {
  const validated = readGalleryV2Draft(input);
  if (!validated.ok) return validated;
  const prepared = filterStackForApply(validated.draft, layer);
  // Defend the bridge against a future lenient normaliser silently dropping/reordering rows.
  const before = validated.draft.filters;
  if (
    prepared.filters.length !== before.length ||
    prepared.filters.some((entry, index) => {
      const previous = before[index];
      const keys = Object.keys(previous.params);
      return (
        entry.id !== previous.id ||
        entry.type !== previous.type ||
        entry.enabled !== previous.enabled ||
        entry.algo !== getFilterDefinition(entry.type).algo ||
        Object.keys(entry.params).length !== keys.length ||
        keys.some(
          (key) =>
            !Object.prototype.hasOwnProperty.call(entry.params, key) || entry.params[key] !== previous.params[key]
        )
      );
    })
  )
    return refused('invalid-stack');
  const checked = readGalleryV2Draft(prepared);
  return checked.ok ? { ok: true, candidate: checked.draft } : checked;
}
