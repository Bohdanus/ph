import { describe, expect, it, vi } from 'vitest';

import {
  applyFilterStackV2,
  FilterContractError,
  normalizeFilterStackV2,
  readStoredFilterStack,
  type FilterAlgorithmRun,
} from '../filter-contract.ts';
import { validateFilterToolArgs } from '../../tools/filter.ts';
import { operationForTool, UnsupportedHistoryFeatureError } from '../../contexts/history-adapter.ts';
import type { DurableLayerSnapshot } from '../../contexts/history-model.ts';
import type { HistoryItem } from '../../contexts/history-types.ts';
import { TOOL_ACTION } from '../../util/constants.ts';

const entry = (version: 1 | 2, id: string) =>
  version === 1
    ? { id, type: 'adjustment.invert', enabled: true }
    : { id, type: 'adjustment.invert', algo: 1, enabled: true, params: {} };

const stack = (version: 1 | 2, filters: unknown[]) =>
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

describe('dense stored filter replay', () => {
  for (const version of [1, 2] as const) {
    it.each([0, 1, 2])(`rejects a hole at index %i in version ${version}`, (index) => {
      const filters = Array.from({ length: 3 }, (_, i) => entry(version, `f${i}`));
      delete filters[index];
      Object.freeze(filters);
      const stored = stack(version, filters);
      const expected = { code: 'malformed-entry', entryIndex: index };
      expect(refusal(() => readStoredFilterStack(stored))).toMatchObject(expected);
      expect(refusal(() => validateFilterToolArgs({ toolName: 'filter', stack: stored } as never))).toMatchObject(
        expected
      );
      expect(Object.hasOwn(filters, index)).toBe(false);
      expect(filters).toHaveLength(3);
    });

    it(`rejects all holes and inherited indices in version ${version}`, () => {
      expect(refusal(() => readStoredFilterStack(stack(version, new Array(3))))).toMatchObject({
        code: 'malformed-entry',
        entryIndex: 0,
      });
      const filters = new Array(2);
      filters[1] = entry(version, 'second');
      Object.setPrototypeOf(filters, Object.assign(Object.create(Array.prototype), { 0: entry(version, 'inherited') }));
      expect(refusal(() => readStoredFilterStack(stack(version, filters)))).toMatchObject({
        code: 'malformed-entry',
        entryIndex: 0,
      });
      expect(Object.hasOwn(filters, 0)).toBe(false);
    });

    it.each([undefined, null])(`rejects an explicit %s in version ${version}`, (value) => {
      expect(refusal(() => readStoredFilterStack(stack(version, [value])))).toMatchObject({
        code: 'malformed-entry',
        entryIndex: 0,
      });
    });
  }

  it('rejects structured-cloned holes and JSON nulls without running a partial v2 stack', () => {
    const filters = [entry(2, 'first'), entry(2, 'second')];
    delete filters[1];
    const stored = stack(2, filters);
    for (const candidate of [structuredClone(stored), JSON.parse(JSON.stringify(stored)) as unknown]) {
      const run = vi.fn();
      expect(
        refusal(() => {
          const parsed = readStoredFilterStack(candidate);
          if (parsed.version === 2) applyFilterStackV2(new Uint8ClampedArray(4), 1, 1, parsed, null, run);
        })
      ).toMatchObject({ code: 'malformed-entry', entryIndex: 1 });
      expect(run).not.toHaveBeenCalled();
    }
  });

  it('refuses the offending history operation before producing a durable raster operation', () => {
    const layer: DurableLayerSnapshot = {
      id: 'layer',
      name: 'Layer',
      isBedrock: true,
      visible: true,
      opacity: 1,
      fillOpacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 1, height: 1 },
      source: { kind: 'blank', color: '#ffffff', opacity: 1, size: { width: 1, height: 1 }, isBedrock: true },
    };
    const filters = [entry(2, 'first'), entry(2, 'second')];
    delete filters[1];
    const item: HistoryItem = {
      id: 'sparse-filter',
      actionName: TOOL_ACTION,
      layerId: layer.id,
      args: { toolName: 'filter', stack: stack(2, filters) },
    };
    expect(() => operationForTool(item, layer)).toThrow(UnsupportedHistoryFeatureError);
    try {
      operationForTool(item, layer);
      throw new Error('Expected the history operation to be refused.');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'unsupported-history-feature',
        historyId: 'sparse-filter',
        message: expect.stringContaining('Filter entry 1'),
      });
    }
    const valid = { ...item, args: { toolName: 'filter', stack: stack(2, [entry(2, 'first')]) } };
    expect(operationForTool(valid, layer)).toMatchObject({ kind: 'apply-raster-processor', processorId: 'filter' });
  });

  it('preserves empty stacks, dense ordering, legacy defaults and disabled v2 entries', () => {
    expect(readStoredFilterStack(stack(1, []))).toEqual({ version: 1, filters: [] });
    expect(readStoredFilterStack({ version: 1, filters: [{ id: 'legacy', type: 'adjustment.invert' }] })).toEqual({
      version: 1,
      filters: [entry(1, 'legacy')],
    });
    const dense = stack(2, [entry(2, 'first'), { ...entry(2, 'second'), enabled: false }]);
    expect(readStoredFilterStack(dense)).toEqual(dense);
    expect(refusal(() => readStoredFilterStack(stack(2, [entry(2, 'same'), entry(2, 'same')])))).toMatchObject({
      code: 'duplicate-id',
      entryIndex: 1,
    });
    expect(
      refusal(() =>
        readStoredFilterStack(
          stack(
            1,
            Array.from({ length: 17 }, (_, i) => entry(1, `f${i}`))
          )
        )
      )
    ).toMatchObject({ code: 'too-many-filters' });
  });

  it('accepts the exact limit as a fresh dense stack in both versions', () => {
    for (const version of [1, 2] as const) {
      const filters = Array.from({ length: 16 }, (_, index) => entry(version, `f${index}`));
      const parsed = readStoredFilterStack(stack(version, filters));
      expect(parsed.filters.map((filter) => filter.id)).toEqual(filters.map((filter) => filter.id));
      expect(parsed.filters).not.toBe(filters);
      expect(parsed.filters[0]).not.toBe(filters[0]);
    }
  });

  it('executes a valid dense v2 stack in order, skipping disabled entries', () => {
    const stored = stack(2, [
      { id: 'first', type: 'blur.box', algo: 1, enabled: true, params: { radius: 1 } },
      { ...entry(2, 'disabled'), enabled: false },
      { id: 'last', type: 'blur.box', algo: 1, enabled: true, params: { radius: 2 } },
    ]);
    const parsed = readStoredFilterStack(stored);
    if (parsed.version !== 2) throw new Error('Expected a version 2 stack.');
    const run = vi.fn<FilterAlgorithmRun>((_algorithm, raster) => raster.data.slice());
    const pixels = new Uint8ClampedArray([10, 20, 30, 255]);
    expect([...applyFilterStackV2(pixels, 1, 1, parsed, null, run)]).toEqual([...pixels]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([, , params]) => params)).toEqual([{ radius: 1 }, { radius: 2 }]);
    expect(parsed.filters.map((filter) => filter.id)).toEqual(['first', 'disabled', 'last']);
  });

  it('keeps the panel normalizer deliberately lenient about holes', () => {
    const filters = [entry(2, 'first'), entry(2, 'second')];
    delete filters[0];
    expect(normalizeFilterStackV2(stack(2, filters)).filters.map((filter) => filter.id)).toEqual(['second']);
  });
});
