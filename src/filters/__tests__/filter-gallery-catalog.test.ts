import { describe, expect, it } from 'vitest';

import { deriveFilterCatalog, FILTER_CATALOG, menuPathLabel } from '../filter-gallery-catalog.ts';
import { FILTER_MENU, FILTER_REGISTRY, type FilterDefinition } from '../filter-registry.ts';
import { addFilter, EMPTY_FILTER_STACK, FILTER_STACK_V1_TYPES, isAvailableFilterType } from '../filter-stack.ts';

/**
 * PEWORK-1030 (audit C, M1 and the catalog half of GAL-V2): the Filter Gallery's list is derived
 * from the filter registry, so it cannot call a shipped filter "not verified" again.
 */

const definition = (overrides: Partial<FilterDefinition> & Pick<FilterDefinition, 'type' | 'label'>) =>
  ({
    menuPath: ['Filter', 'Test', `${overrides.label}…`],
    kind: 'neighbourhood',
    params: [],
    halo: () => 1,
    usesSeed: false,
    algo: 1,
    algorithms: { 1: { cpu: ({ data }) => data.slice() } },
    ...overrides,
  }) as FilterDefinition;

describe('the Filter Gallery catalog', () => {
  it('is the derivation of the registry, the menu and the version 1 types, not a list of its own', () => {
    expect(FILTER_CATALOG).toEqual(
      deriveFilterCatalog({ registry: FILTER_REGISTRY, menu: FILTER_MENU, stackTypes: FILTER_STACK_V1_TYPES })
    );
  });

  it('lists exactly Invert (usable) and the synchronous menu filters (pointing at the menu), in that order', () => {
    // Hand-written expectation of today's registry: a registry or menu change that moves this list
    // has to be looked at, not regenerated.
    const reason = (path: string) =>
      `Use ${path} instead: the Filter Gallery can only stack Invert until it writes version 2 filter stacks.`;
    expect(FILTER_CATALOG).toEqual([
      { type: 'adjustment.invert', label: 'Invert', available: true },
      {
        type: 'blur.gaussian',
        label: 'Gaussian Blur',
        available: false,
        unavailableReason: reason('Filter ▸ Blur ▸ Gaussian Blur…'),
      },
      {
        type: 'sharpen.unsharp-mask',
        label: 'Unsharp Mask',
        available: false,
        unavailableReason: reason('Filter ▸ Sharpen ▸ Unsharp Mask…'),
      },
      {
        type: 'other.high-pass',
        label: 'High Pass',
        available: false,
        unavailableReason: reason('Filter ▸ Other ▸ High Pass…'),
      },
      // PEWORK-1039: listed as the other parametric filters are, NOT usable in a Gallery stack; it points at the menu.
      {
        type: 'other.fringe-reduction',
        label: 'Reduce Color Fringing',
        available: false,
        unavailableReason: reason('Filter ▸ Other ▸ Reduce Color Fringing…'),
      },
    ]);
  });

  it('never calls a filter the Filter menu ships "not available" or "not verified"', () => {
    for (const entry of FILTER_CATALOG) {
      expect(entry.unavailableReason ?? '', entry.type).not.toMatch(/not available|not been verified|not verified/i);
      if (!entry.available) {
        const shipped = FILTER_MENU as readonly string[];
        expect(shipped, entry.type).toContain(entry.type);
        const path = FILTER_REGISTRY[entry.type as keyof typeof FILTER_REGISTRY].menuPath;
        expect(entry.unavailableReason, entry.type).toContain(menuPathLabel(path));
      }
    }
  });

  it('lists nothing the registry does not hold: the Brightness/Contrast and Gradient Map placeholders are gone', () => {
    for (const entry of FILTER_CATALOG) expect(Object.keys(FILTER_REGISTRY), entry.type).toContain(entry.type);
    const types = FILTER_CATALOG.map((entry) => entry.type);
    expect(types).not.toContain('adjustment.brightness-contrast');
    expect(types).not.toContain('adjustment.gradient-map');
    // Registered but not offered by the menu (Box Blur), and the CPU-sliced filters, are not listed.
    for (const type of ['blur.box', 'noise.median', 'blur.surface', 'noise.dust-and-scratches']) {
      expect(types).not.toContain(type);
    }
  });

  it('labels each entry with its registry label, and only the usable ones can be added to a stack', () => {
    for (const entry of FILTER_CATALOG) {
      expect(entry.label).toBe(FILTER_REGISTRY[entry.type as keyof typeof FILTER_REGISTRY].label);
      expect(isAvailableFilterType(entry.type), entry.type).toBe(entry.available);
      const added = addFilter(EMPTY_FILTER_STACK, entry.type as never, 'x');
      expect(added === EMPTY_FILTER_STACK, entry.type).toBe(!entry.available);
    }
  });

  it('is frozen, entries included', () => {
    expect(Object.isFrozen(FILTER_CATALOG)).toBe(true);
    for (const entry of FILTER_CATALOG) expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(FILTER_STACK_V1_TYPES)).toBe(true);
  });
});

describe('deriveFilterCatalog', () => {
  const a = definition({ type: 'test.a', label: 'A' });
  const b = definition({ type: 'test.b', label: 'B', menuPath: ['Filter', 'Blur', 'B…'] });
  const sliced = definition({ type: 'test.sliced', label: 'Sliced', execution: 'async-cpu-sliced' });
  const registry = { 'test.a': a, 'test.b': b, 'test.sliced': sliced };

  it('puts the stack types first, then the synchronous menu types in menu order', () => {
    expect(
      deriveFilterCatalog({ registry, menu: ['test.sliced', 'test.b', 'test.a'], stackTypes: ['test.a'] })
    ).toEqual([
      { type: 'test.a', label: 'A', available: true },
      {
        type: 'test.b',
        label: 'B',
        available: false,
        unavailableReason:
          'Use Filter ▸ Blur ▸ B… instead: the Filter Gallery can only stack A until it writes version 2 filter stacks.',
      },
    ]);
  });

  it('a newly registered synchronous menu filter appears with no edit to the catalog', () => {
    const c = definition({ type: 'test.c', label: 'C' });
    const catalog = deriveFilterCatalog({
      registry: { ...registry, 'test.c': c },
      menu: ['test.b', 'test.c'],
      stackTypes: ['test.a'],
    });
    expect(catalog.map((entry) => entry.type)).toEqual(['test.a', 'test.b', 'test.c']);
  });

  it('skips unregistered and repeated types, and inherited keys, instead of guessing a label', () => {
    const catalog = deriveFilterCatalog({
      registry,
      menu: ['test.b', 'test.b', 'nope', 'toString', '__proto__', 'test.a'],
      stackTypes: ['test.a', 'test.a', 'missing', 'constructor'],
    });
    expect(catalog.map((entry) => [entry.type, entry.available])).toEqual([
      ['test.a', true],
      ['test.b', false],
    ]);
  });

  it('with no stack type, says the Gallery cannot stack any filter', () => {
    const [entry] = deriveFilterCatalog({ registry, menu: ['test.a'], stackTypes: [] });
    expect(entry.unavailableReason).toBe(
      'Use Filter ▸ Test ▸ A… instead: the Filter Gallery cannot stack any filter until it writes version 2 filter stacks.'
    );
  });

  it('does not touch its input and returns a fresh frozen list each call', () => {
    const menu = ['test.b'];
    const stackTypes = ['test.a'];
    const first = deriveFilterCatalog({ registry, menu, stackTypes });
    const second = deriveFilterCatalog({ registry, menu, stackTypes });
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(menu).toEqual(['test.b']);
    expect(stackTypes).toEqual(['test.a']);
    expect(Object.keys(registry)).toEqual(['test.a', 'test.b', 'test.sliced']);
  });
});
