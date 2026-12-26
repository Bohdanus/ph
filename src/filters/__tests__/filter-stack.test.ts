import { describe, expect, it } from 'vitest';

import {
  EMPTY_FILTER_STACK,
  MAX_FILTER_STACK_LENGTH,
  activeFilters,
  addFilter,
  applyFilterStackCpu,
  moveFilter,
  normalizeFilterStack,
  removeFilter,
  setFilterEnabled,
  type FilterStack,
} from '../filter-stack.ts';
import { FILTER_CATALOG } from '../filter-gallery-catalog.ts';
import { INVERT_FRAGMENT_SHADER } from '../webgl2-filter-runner.ts';
import { invertPixels } from '../../tools/invert.ts';

const invertOnce: FilterStack = { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] };

describe('filter stack', () => {
  it('survives a JSON round trip unchanged, unlike the proposal graph (F02)', () => {
    const stack = addFilter(addFilter(EMPTY_FILTER_STACK, 'adjustment.invert', 'a'), 'adjustment.invert', 'b');
    const reloaded = normalizeFilterStack(JSON.parse(JSON.stringify(stack)));
    expect(reloaded).toEqual(stack);
    expect(structuredClone(stack)).toEqual(stack);
  });

  it('adds a filter exactly once per call and refuses a duplicate id (F04)', () => {
    const once = addFilter(EMPTY_FILTER_STACK, 'adjustment.invert', 'a');
    expect(once.filters).toHaveLength(1);
    expect(addFilter(once, 'adjustment.invert', 'a')).toBe(once);
    expect(EMPTY_FILTER_STACK.filters).toHaveLength(0);
  });

  it('refuses to add an unavailable filter, and keeps it listed in the catalog', () => {
    const unavailable = FILTER_CATALOG.filter((entry) => !entry.available);
    expect(unavailable.length).toBeGreaterThan(0);
    for (const entry of unavailable) {
      const reason = entry.unavailableReason;
      expect(typeof reason).toBe('string');
      expect(reason).not.toBe('');
      expect(addFilter(EMPTY_FILTER_STACK, entry.type as never, 'x')).toBe(EMPTY_FILTER_STACK);
    }
  });

  it('normalizes untrusted input: drops unknown, unavailable, malformed and duplicate entries', () => {
    const stack = normalizeFilterStack({
      version: 1,
      filters: [
        { id: 'a', type: 'adjustment.invert', enabled: true },
        { id: 'a', type: 'adjustment.invert', enabled: true },
        { id: 'b', type: 'blur.gaussian', enabled: true },
        { id: 'c', type: 'nope' },
        { id: '', type: 'adjustment.invert' },
        null,
        { id: 'd', type: 'adjustment.invert', enabled: false },
        { id: 'e', type: 'adjustment.invert' },
      ],
    });
    expect(stack.filters.map((entry) => [entry.id, entry.enabled])).toEqual([
      ['a', true],
      ['d', false],
      ['e', true],
    ]);
    expect(normalizeFilterStack({ version: 2, filters: [] })).toEqual({ version: 1, filters: [] });
    expect(normalizeFilterStack(undefined)).toEqual({ version: 1, filters: [] });
  });

  it('caps the stack length', () => {
    const filters = Array.from({ length: MAX_FILTER_STACK_LENGTH + 5 }, (_, i) => ({
      id: `f${i}`,
      type: 'adjustment.invert',
      enabled: true,
    }));
    expect(normalizeFilterStack({ version: 1, filters }).filters).toHaveLength(MAX_FILTER_STACK_LENGTH);
  });

  it('rejects invalid reorder indices and preserves the original stack', () => {
    const stack: FilterStack = {
      version: 1,
      filters: ['a', 'b', 'c'].map((id) => ({ id, type: 'adjustment.invert', enabled: id !== 'b' })),
    };
    const original = structuredClone(stack);
    for (const invalid of [NaN, Infinity, -Infinity, 0.5, -0.5]) {
      expect(moveFilter(stack, invalid, 1)).toBe(stack);
      expect(moveFilter(stack, 1, invalid)).toBe(stack);
    }
    expect(moveFilter(stack, -1, 0)).toBe(stack);
    expect(moveFilter(stack, 3, 0)).toBe(stack);
    for (const [from, to, ids] of [
      [0, 2, ['b', 'c', 'a']],
      [2, 0, ['c', 'a', 'b']],
      [0, 99, ['b', 'c', 'a']],
      [2, -99, ['c', 'a', 'b']],
      // `splice` counts a small negative index from the end, so the move must clamp it to the front itself.
      [2, -1, ['c', 'a', 'b']],
    ] as const) {
      const result = moveFilter(stack, from, to);
      expect(result.filters).toEqual(ids.map((id) => original.filters.find((entry) => entry.id === id)));
    }
    expect(stack).toEqual(original);
  });

  it('toggles, moves and removes by id without mutating the input', () => {
    const stack = addFilter(addFilter(EMPTY_FILTER_STACK, 'adjustment.invert', 'a'), 'adjustment.invert', 'b');
    const hidden = setFilterEnabled(stack, 'a', false);
    expect(activeFilters(hidden).map((entry) => entry.id)).toEqual(['b']);
    expect(moveFilter(stack, 0, 1).filters.map((entry) => entry.id)).toEqual(['b', 'a']);
    expect(moveFilter(stack, 0, 99).filters.map((entry) => entry.id)).toEqual(['b', 'a']);
    expect(removeFilter(stack, 'a').filters.map((entry) => entry.id)).toEqual(['b']);
    expect(stack.filters.map((entry) => [entry.id, entry.enabled])).toEqual([
      ['a', true],
      ['b', true],
    ]);
  });

  it('runs on the CPU in stack order: invert twice is the identity, hidden filters are skipped', () => {
    const source = new Uint8ClampedArray([10, 100, 200, 0, 0, 255, 128, 77]);
    const twice = new Uint8ClampedArray(source);
    applyFilterStackCpu(
      twice,
      addFilter(addFilter(EMPTY_FILTER_STACK, 'adjustment.invert', 'a'), 'adjustment.invert', 'b'),
      null
    );
    expect([...twice]).toEqual([...source]);

    const once = new Uint8ClampedArray(source);
    applyFilterStackCpu(once, invertOnce, null);
    expect([...once]).toEqual([245, 155, 55, 0, 255, 0, 127, 77]);

    const hidden = new Uint8ClampedArray(source);
    applyFilterStackCpu(hidden, setFilterEnabled(invertOnce, 'a', false), null);
    expect([...hidden]).toEqual([...source]);
  });
});

/**
 * The shader's integer coverage blend, transcribed line for line. GLSL `int` division of
 * non-negative operands truncates, as `Math.trunc` does here.
 */
const shaderCoverageStep = (value: number, coverage: number): number => {
  const d = 255 - 2 * value;
  const p = d * coverage;
  const step = p >= 0 ? Math.trunc((p + 127) / 255) : -Math.trunc((-p + 127) / 255);
  return Math.min(255, Math.max(0, value + step));
};

describe('WebGL2 invert shader arithmetic', () => {
  it('is the transcription tested here', () => {
    expect(INVERT_FRAGMENT_SHADER).toContain('int d = 255 - 2 * value;');
    expect(INVERT_FRAGMENT_SHADER).toContain('int p = d * coverage;');
    expect(INVERT_FRAGMENT_SHADER).toContain('int stepValue = p >= 0 ? (p + 127) / 255 : -((-p + 127) / 255);');
    expect(INVERT_FRAGMENT_SHADER).toContain('return clamp(value + stepValue, 0, 255);');
    expect(INVERT_FRAGMENT_SHADER).toContain('source.a');
  });

  it('matches the CPU invertPixels byte for byte for every value and coverage', () => {
    const data = new Uint8ClampedArray(256 * 256 * 4);
    const mask = new Uint8Array(256 * 256);
    for (let value = 0; value < 256; value++) {
      for (let coverage = 0; coverage < 256; coverage++) {
        const pixel = value * 256 + coverage;
        data.set([value, value, value, 255 - coverage], pixel * 4);
        mask[pixel] = coverage;
      }
    }
    const cpu = new Uint8ClampedArray(data);
    invertPixels(cpu, mask);

    let mismatches = 0;
    for (let value = 0; value < 256; value++) {
      for (let coverage = 0; coverage < 256; coverage++) {
        const offset = (value * 256 + coverage) * 4;
        const expected = shaderCoverageStep(value, coverage);
        if (cpu[offset] !== expected || cpu[offset + 3] !== 255 - coverage) mismatches++;
      }
    }
    expect(mismatches).toBe(0);
  });
});
