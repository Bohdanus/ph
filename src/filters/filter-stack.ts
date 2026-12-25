import { invertPixels } from '../tools/invert.ts';

/**
 * The filter stack: an ordered list of filters applied to one layer, bottom (first) to top
 * (last), as plain data.
 *
 * This is the representation the PEWORK-153 intake chose instead of the proposal's runtime graph
 * (`impl/ai-filters-phase1-20261123`, review findings F02/F03): that graph kept `Map`s that
 * `JSON.parse(JSON.stringify(...))` turned into empty objects, wired ports by fabricated ids, and
 * ran consumers before their inputs. An array has one order, survives structured cloning, history
 * args and save/reopen unchanged, and needs no port bookkeeping for a linear stack. A DAG can come
 * back later as a new `version` if a filter ever needs more than one input.
 */
export type FilterStackVersion = 1;

/**
 * The types a version 1 stack may hold: only those whose whole path is verified, Invert. Version 1
 * is frozen (stored stacks replay with this arithmetic forever), so this list does not grow: a new
 * Gallery filter comes with the Gallery's move to version 2 stacks. What the Gallery LISTS is
 * `filter-gallery-catalog.ts`, derived from the filter registry.
 */
export const FILTER_STACK_V1_TYPES = Object.freeze(['adjustment.invert'] as const);

export type FilterType = (typeof FILTER_STACK_V1_TYPES)[number];

export type FilterStackEntry = {
  /** Stable within the stack, so React keys and removal survive reordering. */
  id: string;
  type: FilterType;
  enabled: boolean;
};

export type FilterStack = {
  version: FilterStackVersion;
  filters: FilterStackEntry[];
};

/** The most filters one stack may hold, so stored args and GPU passes stay bounded. */
export const MAX_FILTER_STACK_LENGTH = 16;

export const EMPTY_FILTER_STACK: FilterStack = Object.freeze({ version: 1, filters: [] }) as FilterStack;

export const isAvailableFilterType = (type: unknown): type is FilterType =>
  (FILTER_STACK_V1_TYPES as readonly unknown[]).includes(type);

/**
 * Validates a stack read from tool args, history or a saved document. Anything malformed or not
 * available is dropped rather than trusted, ids are made unique, and the length is capped. The
 * result is a fresh object: callers may mutate it without touching the input.
 */
export const normalizeFilterStack = (input: unknown): FilterStack => {
  const raw = (input as { version?: unknown; filters?: unknown } | null | undefined) ?? undefined;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.filters)) return { version: 1, filters: [] };

  const seen = new Set<string>();
  const filters: FilterStackEntry[] = [];
  for (const candidate of raw.filters as unknown[]) {
    if (filters.length >= MAX_FILTER_STACK_LENGTH) break;
    const entry = candidate as Partial<FilterStackEntry> | null;
    if (!entry || typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 64) continue;
    if (!isAvailableFilterType(entry.type) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    filters.push({ id: entry.id, type: entry.type, enabled: entry.enabled !== false });
  }
  return { version: 1, filters };
};

/** The filters that will actually run, in order. An empty result is the identity. */
export const activeFilters = (stack: FilterStack): FilterStackEntry[] => stack.filters.filter((entry) => entry.enabled);

export const addFilter = (stack: FilterStack, type: FilterType, id: string): FilterStack => {
  if (!isAvailableFilterType(type) || stack.filters.length >= MAX_FILTER_STACK_LENGTH) return stack;
  if (stack.filters.some((entry) => entry.id === id)) return stack;
  return { version: 1, filters: [...stack.filters, { id, type, enabled: true }] };
};

export const removeFilter = (stack: FilterStack, id: string): FilterStack => ({
  version: 1,
  filters: stack.filters.filter((entry) => entry.id !== id),
});

export const setFilterEnabled = (stack: FilterStack, id: string, enabled: boolean): FilterStack => ({
  version: 1,
  filters: stack.filters.map((entry) => (entry.id === id ? { ...entry, enabled } : entry)),
});

/**
 * Moves the entry at `from` to `to`. A `from` outside the stack, and a `from` or `to` that is not a whole number, leave
 * the stack as it is: `splice` would turn NaN into index zero and cut a fraction short. A whole `to` beyond either end
 * is clamped to that end.
 */
export const moveFilter = (stack: FilterStack, from: number, to: number): FilterStack => {
  const filters = [...stack.filters];
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= filters.length) return stack;
  const target = Math.max(0, Math.min(filters.length - 1, to));
  const [moved] = filters.splice(from, 1);
  filters.splice(target, 0, moved);
  return { version: 1, filters };
};

/**
 * The CPU reference for every available filter, applied in stack order to straight-alpha 8-bit
 * RGBA, in place. With a selection mask, each filter moves a pixel toward its result by the
 * pixel's coverage, as the existing Invert command does.
 *
 * It is the definition the GPU path is tested against byte for byte, and the path history replay
 * falls back to where WebGL2 is unavailable, so a document always reopens with the same pixels.
 */
export const applyFilterStackCpu = (data: Uint8ClampedArray, stack: FilterStack, mask: Uint8Array | null): void => {
  for (const entry of activeFilters(stack)) {
    switch (entry.type) {
      case 'adjustment.invert':
        invertPixels(data, mask);
        break;
      default: {
        const exhaustive: never = entry.type;
        throw new Error(`Filter ${String(exhaustive)} has no implementation`);
      }
    }
  }
};
