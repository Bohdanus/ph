// PEWORK-1527: the planner refuses an oversized stack before building it, and plans what building a selection holds.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { planFilterPeak } from '../filter-memory-plan.ts';
import { MAX_FILTER_STACK_LENGTH } from '../filter-stack.ts';

const request = (over: Record<string, unknown> = {}) => ({
  type: 'adjustment.invert',
  params: {},
  width: 100,
  height: 10,
  hasSelection: false,
  stackLength: 1,
  ...over,
});
const N = 1000;

afterEach(() => vi.restoreAllMocks());

describe('the stack length', () => {
  it.each([1, 2])('plans the largest a stack can hold (version %i)', (version) => {
    expect(planFilterPeak(request({ version, stackLength: MAX_FILTER_STACK_LENGTH })).ok).toBe(true);
  });

  it.each([MAX_FILTER_STACK_LENGTH + 1, Number.MAX_SAFE_INTEGER])(
    'refuses %i without building that many entries',
    (stackLength) => {
      const from = vi.spyOn(Array, 'from');

      expect(planFilterPeak(request({ stackLength }))).toMatchObject({ ok: false, reason: 'invalid-request' });

      expect(from).not.toHaveBeenCalled();
    }
  );
});

describe('a selection', () => {
  const plan = (over: Record<string, unknown>) => {
    const outcome = planFilterPeak(request(over));
    if (!outcome.ok) throw new Error(outcome.detail);
    return outcome;
  };

  it.each([1, 2])('is planned at what feathering it holds: 12N with its result (version %i)', (version) => {
    const selected = plan({ version, hasSelection: true });
    const mask = selected.items.filter(({ scope }) => scope === 'mask').reduce((sum, { bytes }) => sum + bytes, 0);
    const result = selected.items.find(({ label }) => label === 'selection coverage mask')!.bytes;

    expect(mask + result).toBe(12 * N);
    // Canvas, ImageData and staging 12N, then the mask phase, which outweighs a small run.
    expect(selected.cpuBytes).toBe(12 * N + 12 * N);
  });

  it('adds nothing to the GPU bytes, and nothing at all when there is none', () => {
    const none = plan({ hasSelection: false });

    expect(none.items.some(({ scope }) => scope === 'mask')).toBe(false);
    expect(none.cpuBytes).toBe(16 * N);
    expect(plan({ hasSelection: true }).gpuBytes).toBe(none.gpuBytes);
  });

  it('of a sliced filter is planned beside the input and output its dialog already holds: 20N more, not 12N', () => {
    const side = 1000;
    const pixels = side * side;
    const sliced = { type: 'noise.median', params: { radius: 3 }, width: side, height: side };

    const none = plan({ ...sliced, hasSelection: false });
    const selected = plan({ ...sliced, hasSelection: true });

    expect(selected.paths).toEqual(['cpu-sliced']);
    // Canvas, ImageData, staging and the coverage result 13N; the offered input and output 8N; building the mask 11N.
    expect(selected.cpuBytes).toBe(32 * pixels);
    expect(none.cpuBytes).toBeLessThan(selected.cpuBytes);
  });
});
