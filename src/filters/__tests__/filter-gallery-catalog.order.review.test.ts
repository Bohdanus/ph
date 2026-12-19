// WHERE: new file src/filters/__tests__/filter-gallery-catalog.order.review.test.ts (or paste the two `it`s into the
// `describe('deriveFilterCatalog', ...)` block of filter-gallery-catalog.test.ts, reusing its `definition` helper).
// WHY: the card's tests only ever pass ONE stack type, so two mutants of deriveFilterCatalog survive:
//   C08  entries.push(...) -> entries.unshift(...) in the stack loop  (reverses the order of several stack types)
//   C11  stackLabels.join(', ') -> stackLabels.join(' ')               (the "can only stack A, B" wording)
// Both tests PASS at HEAD and FAIL on the corresponding mutant (proved in the review report).
import { describe, expect, it } from 'vitest';

import { deriveFilterCatalog } from '../filter-gallery-catalog.ts';
import type { FilterDefinition } from '../filter-registry.ts';

const definition = (type: string, label: string, menuPath: string[]) =>
  ({
    type,
    label,
    menuPath,
    kind: 'neighbourhood',
    params: [],
    halo: () => 1,
    usesSeed: false,
    algo: 1,
    algorithms: { 1: { cpu: ({ data }: { data: Uint8ClampedArray }) => data.slice() } },
  }) as unknown as FilterDefinition;

const registry = {
  'test.a': definition('test.a', 'A', ['Filter', 'Test', 'A…']),
  'test.b': definition('test.b', 'B', ['Filter', 'Test', 'B…']),
  'test.c': definition('test.c', 'C', ['Filter', 'Blur', 'C…']),
};

describe('deriveFilterCatalog with several stack types', () => {
  it('lists the stack types in the order given, before every menu entry', () => {
    const catalog = deriveFilterCatalog({ registry, menu: ['test.c'], stackTypes: ['test.b', 'test.a'] });
    expect(catalog.map((entry) => [entry.type, entry.available])).toEqual([
      ['test.b', true],
      ['test.a', true],
      ['test.c', false],
    ]);
  });

  it('names every stackable filter in the reason, in stack order, separated by a comma and a space', () => {
    const [, , menuEntry] = deriveFilterCatalog({ registry, menu: ['test.c'], stackTypes: ['test.a', 'test.b'] });
    expect(menuEntry.unavailableReason).toBe(
      'Use Filter ▸ Blur ▸ C… instead: the Filter Gallery can only stack A, B until it writes version 2 filter stacks.'
    );
  });
});
