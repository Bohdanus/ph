import { FILTER_STACK_V1_TYPES } from './filter-stack.ts';
import { FILTER_MENU, FILTER_REGISTRY, type FilterDefinition } from './filter-registry.ts';

/**
 * What the Filter Gallery lists (PEWORK-1030, audit C finding M1): a view DERIVED from the filter
 * registry, so the Gallery and the Filter menu cannot disagree about which filters ship.
 *
 * Before this the Gallery held its own hand-written list, which called Gaussian Blur and Unsharp
 * Mask "Not available yet ... not verified" while the Filter menu offered both as working commands,
 * and listed Brightness/Contrast and Gradient Map, which no registry holds.
 *
 * The rule (`deriveFilterCatalog`), in order:
 * 1. Every type a version 1 stack may hold (`FILTER_STACK_V1_TYPES`, Invert only) is listed and
 *    usable. The Gallery still writes version 1 stacks, so these are the only filters it can add.
 * 2. Then every filter the Filter menu offers (`FILTER_MENU`, in menu order) that runs synchronously
 *    with a live preview (`execution` absent or 'sync') is listed but not usable, and its reason
 *    names the menu command that applies it. It is not "unverified": it ships, just not here yet.
 * 3. Nothing else: no type outside the registry, no registered filter the menu does not offer
 *    (Box Blur), and none of the CPU-sliced filters (Median, Surface Blur, Dust & Scratches), whose
 *    dialog runs in slices with no live preview, which a Gallery stack cannot do.
 *
 * Making the step-2 entries usable is the Gallery's move to version 2 stacks (audit C slice GAL-V2),
 * which is a separate change: this module only stops the two lists from contradicting each other.
 */

export type FilterCatalogEntry = Readonly<{
  type: string;
  label: string;
  /** False keeps the entry visible but unusable, with `unavailableReason` shown to the user. */
  available: boolean;
  unavailableReason?: string;
}>;

export type FilterCatalogSource = Readonly<{
  registry: Readonly<Record<string, FilterDefinition>>;
  /** The Filter menu's types, in menu order. */
  menu: readonly string[];
  /** The types a Gallery stack may hold. */
  stackTypes: readonly string[];
}>;

const has = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

/** The words a menu path is shown with: `Filter ▸ Blur ▸ Gaussian Blur…`. */
export const menuPathLabel = (path: readonly string[]): string => path.join(' ▸ ');

const unavailableReason = (definition: FilterDefinition, stackLabels: readonly string[]): string =>
  `Use ${menuPathLabel(definition.menuPath)} instead: the Filter Gallery ` +
  `${stackLabels.length === 0 ? 'cannot stack any filter' : `can only stack ${stackLabels.join(', ')}`} ` +
  'until it writes version 2 filter stacks.';

/**
 * The Gallery's list from `source`, by the rule in this module's header. Pure: reads `source` once
 * and returns a new frozen array of frozen entries. A type listed twice, or a stack or menu type the
 * registry does not hold, is skipped rather than listed under a guessed label.
 */
export function deriveFilterCatalog(source: FilterCatalogSource): readonly FilterCatalogEntry[] {
  const { registry, menu, stackTypes } = source;
  const entries: FilterCatalogEntry[] = [];
  const listed = new Set<string>();
  const stackLabels: string[] = [];
  for (const type of stackTypes) {
    if (listed.has(type) || !has(registry, type)) continue;
    listed.add(type);
    const { label } = registry[type];
    stackLabels.push(label);
    entries.push(Object.freeze({ type, label, available: true }));
  }
  for (const type of menu) {
    if (listed.has(type) || !has(registry, type)) continue;
    const definition = registry[type];
    if ((definition.execution ?? 'sync') !== 'sync') continue;
    listed.add(type);
    entries.push(
      Object.freeze({
        type,
        label: definition.label,
        available: false,
        unavailableReason: unavailableReason(definition, stackLabels),
      })
    );
  }
  return Object.freeze(entries);
}

/** Every filter the Filter Gallery lists: the registry's view, never a list of its own. */
export const FILTER_CATALOG: readonly FilterCatalogEntry[] = deriveFilterCatalog({
  registry: FILTER_REGISTRY,
  menu: FILTER_MENU,
  stackTypes: FILTER_STACK_V1_TYPES,
});
