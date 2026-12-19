import { describe, expect, it } from 'vitest';

import {
  ADR0005_REFERENCE_COST_MODEL,
  REPLAY_FREEZE_CEILING_MS,
  estimateReplayMs,
  readFilterCostModel,
  replayFreezeVerdict,
  type FilterCostModel,
} from '../replay-cost';

/*
 * Review of PEWORK-1028 (replay-cost.ts). The shipped suite pins the reference model only to within 25 % (GPU) and
 * 35 % (studio), and checks the verdict message only by regex, so a +-5 % edit to a coefficient and every figure in
 * the message (ceil vs floor, the 10 s switch, the default label) survived.
 */

const v2 = (...filters: Array<{ type: string; params: Record<string, number> }>) => ({
  version: 2,
  edge: 'clamp',
  filters: filters.map((f, i) => ({ id: `e${i}`, type: f.type, algo: 1, enabled: true, params: f.params })),
});

describe('the reference model is exactly the figures the brief and the ADR fit state', () => {
  it('4.3 ms fixed + 4.5 ms/MP; Gaussian 1.9, Unsharp 5.9, High Pass 4.9 ms/MP + 0.038 ms/MP/px; fringe 0 + 2', () => {
    expect(ADR0005_REFERENCE_COST_MODEL).toEqual({
      processorFixedMs: 4.3,
      processorBaseMsPerMp: 4.5,
      gpu: {
        'adjustment.invert': { msPerMp: 0, msPerMpPerHaloPx: 0 },
        'blur.gaussian': { msPerMp: 1.9, msPerMpPerHaloPx: 0.038 },
        'sharpen.unsharp-mask': { msPerMp: 5.9, msPerMpPerHaloPx: 0.038 },
        'other.high-pass': { msPerMp: 4.9, msPerMpPerHaloPx: 0.038 },
        'other.fringe-reduction': { msPerMp: 0, msPerMpPerHaloPx: 2 },
      },
    });
    expect(Object.isFrozen(ADR0005_REFERENCE_COST_MODEL)).toBe(true);
    expect(Object.isFrozen(ADR0005_REFERENCE_COST_MODEL.gpu['blur.gaussian'])).toBe(true);
  });

  it('the documented worst GPU step at the 25 MP cap, to the tenth of a millisecond: 446.7 ms', () => {
    const worst = v2({ type: 'sharpen.unsharp-mask', params: { amount: 500, radius: 64, threshold: 0 } });
    const estimate = estimateReplayMs(worst, 25_000_000, { gpu: 'available', model: ADR0005_REFERENCE_COST_MODEL });
    if (!estimate.ok) throw new Error(estimate.detail);
    expect(estimate.ms).toBeCloseTo(4.3 + 25 * (4.5 + 5.9 + 0.038 * 192), 9);
    expect(estimate.ms).toBeCloseTo(446.7, 0);
  });
});

describe('estimateReplayMs: pixel counts are exact safe integers', () => {
  const backend = { gpu: 'available', model: ADR0005_REFERENCE_COST_MODEL };
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '5', null, undefined])(
    '%s pixels is invalid-request',
    (pixels) => {
      expect(estimateReplayMs(v2(), pixels, backend)).toMatchObject({ ok: false, reason: 'invalid-request' });
    }
  );
  it('the largest safe pixel count is estimated, finite', () => {
    const estimate = estimateReplayMs(v2({ type: 'adjustment.invert', params: {} }), Number.MAX_SAFE_INTEGER, backend);
    expect(estimate).toMatchObject({ ok: true });
    expect(Number.isFinite((estimate as { ms: number }).ms)).toBe(true);
  });
});

describe('the cost model coefficient bounds', () => {
  const model: FilterCostModel = {
    processorFixedMs: 0,
    processorBaseMsPerMp: 10,
    gpu: Object.fromEntries(
      Object.keys(ADR0005_REFERENCE_COST_MODEL.gpu).map((type) => [type, { msPerMp: 1, msPerMpPerHaloPx: 0 }])
    ) as FilterCostModel['gpu'],
  };
  it('1e9 is the largest coefficient; zero is allowed, one more or a negative is not', () => {
    expect(readFilterCostModel({ ...model, processorBaseMsPerMp: 1e9 })).toMatchObject({ processorBaseMsPerMp: 1e9 });
    expect(readFilterCostModel({ ...model, processorBaseMsPerMp: 1e9 + 1 })).toMatch(/processorBaseMsPerMp/);
    expect(readFilterCostModel({ ...model, processorBaseMsPerMp: 0 })).toMatchObject({ processorBaseMsPerMp: 0 });
    expect(readFilterCostModel({ ...model, processorBaseMsPerMp: -1e-9 })).toMatch(/processorBaseMsPerMp/);
    expect(readFilterCostModel({ ...model, processorBaseMsPerMp: Number.POSITIVE_INFINITY })).toMatch(
      /processorBaseMsPerMp/
    );
  });
});

describe('replayFreezeVerdict: the message a person reads', () => {
  // 1000 ms per MP of processor base only: an Invert step on p pixels costs exactly p / 1000 ms.
  const model: FilterCostModel = {
    processorFixedMs: 0,
    processorBaseMsPerMp: 1000,
    gpu: Object.fromEntries(
      Object.keys(ADR0005_REFERENCE_COST_MODEL.gpu).map((type) => [type, { msPerMp: 0, msPerMpPerHaloPx: 0 }])
    ) as FilterCostModel['gpu'],
  };
  const backend = { gpu: 'available', model };
  const invert = v2({ type: 'adjustment.invert', params: {} });
  const tail =
    ' with these settings on this layer would take an estimated %S to redo every time you undo or redo past it, longer than the 2.0 s this app allows. This is an estimate. Try a smaller radius or a smaller layer. Your image and history are unchanged.';

  it('under 10 s: tenths of a second, rounded up; the ceiling is "2.0 s"; the default name is "This filter"', () => {
    expect(REPLAY_FREEZE_CEILING_MS).toBe(2000);
    const verdict = replayFreezeVerdict({ stack: invert, pixels: 2_000_001, backend }); // 2000.001 ms
    expect(verdict).toMatchObject({ ok: false, ceilingMs: 2000 });
    expect((verdict as { estimateMs: number }).estimateMs).toBeCloseTo(2000.001, 9);
    expect((verdict as { message: string }).message).toBe(`This filter${tail.replace('%S', '2.1 s')}`);
  });

  it('10 s and over: whole seconds, rounded up', () => {
    const verdict = replayFreezeVerdict({ stack: invert, pixels: 12_345_678, backend, label: '  Surface Blur  ' });
    expect((verdict as { message: string }).message).toBe(`Surface Blur${tail.replace('%S', '13 s')}`);
    const edge = replayFreezeVerdict({ stack: invert, pixels: 9_999_999, backend }); // 9999.999 ms: still tenths
    expect((edge as { message: string }).message).toBe(`This filter${tail.replace('%S', '10.0 s')}`);
    const ten = replayFreezeVerdict({ stack: invert, pixels: 10_000_000, backend }); // exactly 10 s: whole seconds
    expect((ten as { message: string }).message).toBe(`This filter${tail.replace('%S', '10 s')}`);
  });

  it('a blank label falls back to the default; hasCheckpoint false is not a checkpoint', () => {
    const blank = replayFreezeVerdict({
      stack: invert,
      pixels: 3_000_000,
      backend,
      label: '   ',
      hasCheckpoint: false,
    });
    expect(blank).toMatchObject({ ok: false });
    expect((blank as { message: string }).message.startsWith('This filter with these settings')).toBe(true);
    expect(replayFreezeVerdict({ stack: invert, pixels: 3_000_000, backend, hasCheckpoint: true })).toEqual({
      ok: true,
      estimateMs: 3000,
      checkpointed: true,
    });
    expect(replayFreezeVerdict({ stack: invert, pixels: 2_000_000, backend })).toEqual({
      ok: true,
      estimateMs: 2000,
      checkpointed: false,
    });
  });
});
