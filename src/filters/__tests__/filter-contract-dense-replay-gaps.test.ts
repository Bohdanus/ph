import { describe, expect, it } from 'vitest';

import {
  FilterContractError,
  filterStackForApply,
  normalizeFilterStackV2,
  readStoredFilterStack,
} from '../filter-contract.ts';
import { normalizeFilterStack } from '../filter-stack.ts';
import { planFilterStackPeak } from '../filter-memory-plan.ts';
import { ADR0005_REFERENCE_COST_MODEL, estimateReplayMs } from '../replay-cost.ts';

const entry = (version: 1 | 2, id: string) =>
  version === 1
    ? { id, type: 'adjustment.invert', enabled: true }
    : { id, type: 'adjustment.invert', algo: 1, enabled: true, params: {} };

const stack = (version: 1 | 2, filters: unknown) =>
  version === 1 ? { version, filters } : { version, edge: 'clamp', filters };

function refusal(action: () => unknown): FilterContractError {
  try {
    action();
  } catch (error) {
    if (error instanceof FilterContractError) return error;
    throw error;
  }
  throw new Error('Expected the strict reader to refuse the stack.');
}

describe('dense stored filter replay: gaps the first suite leaves open', () => {
  for (const version of [1, 2] as const) {
    // `readFilters` guards `Array.isArray` before it trusts `.length`: an array-like must not be walked.
    it.each([
      ['missing', undefined],
      ['null', null],
      ['a plain object', {}],
      ['a string', 'abc'],
      ['an array-like', { length: 1, 0: entry(version, 'a') }],
    ])(`refuses filters given as %s in version ${version}`, (_label, filters) => {
      const input = stack(version, filters) as Record<string, unknown>;
      if (filters === undefined) delete input.filters;
      expect(refusal(() => readStoredFilterStack(input))).toMatchObject({
        code: 'malformed-stack',
        entryIndex: undefined,
      });
    });

    it(`rejects an inherited index in a one-slot array in version ${version}`, () => {
      const filters = new Array(1);
      Object.setPrototypeOf(filters, Object.assign(Object.create(Array.prototype), { 0: entry(version, 'inherited') }));
      expect(refusal(() => readStoredFilterStack(stack(version, filters)))).toMatchObject({
        code: 'malformed-entry',
        entryIndex: 0,
        message: 'Filter entry 0: The entry is missing.',
      });
    });

    it(`tells a hole from an explicit undefined by message in version ${version}`, () => {
      const holey = [entry(version, 'a'), entry(version, 'b')];
      delete holey[1];
      expect(refusal(() => readStoredFilterStack(stack(version, holey))).message).toBe(
        'Filter entry 1: The entry is missing.'
      );
      expect(refusal(() => readStoredFilterStack(stack(version, [entry(version, 'a'), undefined]))).message).toBe(
        'Filter entry 1: The entry is not an object.'
      );
    });

    it(`checks the length bound before it scans a sparse array in version ${version}`, () => {
      expect(refusal(() => readStoredFilterStack(stack(version, new Array(17))))).toMatchObject({
        code: 'too-many-filters',
      });
      // Would be a 4-billion-slot scan (or a hole report) if the bound did not come first.
      expect(refusal(() => readStoredFilterStack(stack(version, new Array(2 ** 32 - 1))))).toMatchObject({
        code: 'too-many-filters',
      });
      const sparseButLong = [entry(version, 'a')];
      sparseButLong[16] = entry(version, 'z');
      expect(refusal(() => readStoredFilterStack(stack(version, sparseButLong)))).toMatchObject({
        code: 'too-many-filters',
      });
    });

    it(`snapshots each slot with one read, so a getter cannot hand the validator one value and the caller another (v${version})`, () => {
      let reads = 0;
      const filters: unknown[] = [];
      Object.defineProperty(filters, 0, {
        enumerable: true,
        configurable: true,
        get: () => {
          reads += 1;
          return reads === 1 ? entry(version, 'first-read') : entry(version, 'later-read');
        },
      });
      const parsed = readStoredFilterStack(stack(version, filters));
      expect(parsed.filters.map((filter) => filter.id)).toEqual(['first-read']);
      expect(reads).toBe(1);
    });
  }

  it('refuses a sparse stored stack at the other strict entry points without throwing', () => {
    const filters = [entry(2, 'a'), entry(2, 'b'), entry(2, 'c')];
    delete filters[1];
    const sparse = stack(2, filters);
    expect(planFilterStackPeak({ stack: sparse, width: 4, height: 4, hasSelection: false })).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
    expect(estimateReplayMs(sparse, 16, { gpu: 'available', model: ADR0005_REFERENCE_COST_MODEL })).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
  });

  it('keeps the lenient readers dropping a hole anywhere, and what they return is strictly readable', () => {
    for (const index of [0, 1, 2]) {
      const v2 = [entry(2, 'a'), entry(2, 'b'), entry(2, 'c')];
      delete v2[index];
      const kept = ['a', 'b', 'c'].filter((_id, i) => i !== index);
      const normalised = normalizeFilterStackV2(stack(2, v2));
      expect(normalised.filters.map((filter) => filter.id)).toEqual(kept);
      expect(readStoredFilterStack(normalised)).toEqual(normalised);
      expect(readStoredFilterStack(filterStackForApply(stack(2, v2), { isBedrock: false }))).toMatchObject({
        version: 2,
        filters: normalised.filters,
      });

      const v1 = [entry(1, 'a'), entry(1, 'b'), entry(1, 'c')];
      delete v1[index];
      const gallery = normalizeFilterStack(stack(1, v1));
      expect(gallery.filters.map((filter) => filter.id)).toEqual(kept);
      expect(readStoredFilterStack(gallery)).toEqual(gallery);
      expect(normalizeFilterStackV2(stack(1, v1)).filters.map((filter) => filter.id)).toEqual(kept);
    }
  });
});

describe('order of refusal when a stack has several defects', () => {
  it('scans every slot for holes before it validates any entry, so a later hole is reported first', () => {
    const filters: unknown[] = [{ id: 'bad', type: 'blur.motion', algo: 1, enabled: true, params: {} }, entry(2, 'ok')];
    filters[3] = entry(2, 'after-the-hole');
    expect(refusal(() => readStoredFilterStack(stack(2, filters)))).toMatchObject({
      code: 'malformed-entry',
      entryIndex: 2,
    });
  });

  it('reads the edge mode before the filter list, so an unknown edge wins over a sparse list', () => {
    expect(refusal(() => readStoredFilterStack({ version: 2, edge: 'grow', filters: new Array(2) }))).toMatchObject({
      code: 'unknown-edge',
    });
  });
});
