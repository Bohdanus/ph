import { describe, expect, it, vi } from 'vitest';

import { getFilterDefinition, registeredFilterTypes } from '../filter-registry';
import {
  ADR0005_REFERENCE_COST_MODEL,
  GPU_COSTED_FILTER_TYPES,
  REPLAY_FREEZE_CEILING_MS,
  estimateReplayMs,
  readFilterCostModel,
  replayFreezeVerdict,
  type FilterCostModel,
} from '../replay-cost';

const v2 = (...filters: Array<{ type: string; params: Record<string, number>; enabled?: boolean }>) => ({
  version: 2,
  edge: 'clamp',
  filters: filters.map((f, i) => ({
    id: `e${i}`,
    type: f.type,
    algo: 1,
    enabled: f.enabled ?? true,
    params: f.params,
  })),
});
const GPU = { gpu: 'available', model: ADR0005_REFERENCE_COST_MODEL } as const;
const ms = (stack: unknown, pixels: number, backend: unknown = GPU) => {
  const estimate = estimateReplayMs(stack, pixels, backend);
  if (!estimate.ok) throw new Error(`${estimate.reason}: ${estimate.detail}`);
  return estimate.ms;
};

/*
 * The pin: ADR 0005's measured `filter` processor times (Apple M3 Pro, Chrome 158, ANGLE Metal), copied from the
 * ADR's tables with the bench's raster sizes. The tolerance is stated: the reference model is within 25 % of every
 * cell. Sizes: the undo table and the Gaussian dialog use 2304x1728 / 4000x3000 / 4608x3456; the sharpen bench uses
 * 2048x2048 and 4096x4096.
 */
const GPU_TOLERANCE = 0.25;
const MP4 = 2304 * 1728;
const MP12 = 4000 * 3000;
const MP16 = 4608 * 3456;
const SQ4 = 2048 * 2048;
const SQ16 = 4096 * 4096;
const GPU_CELLS: ReadonlyArray<[string, unknown, number, number]> = [
  // Undo after 10 Invert steps: "of which processor calls" / 9 calls (ADR 0005 "The application, through the real UI").
  [
    'Invert replay 4 MP',
    { version: 1, filters: [{ id: 'i', type: 'adjustment.invert', enabled: true }] },
    MP4,
    186 / 9,
  ],
  [
    'Invert replay 12 MP',
    { version: 1, filters: [{ id: 'i', type: 'adjustment.invert', enabled: true }] },
    MP12,
    568 / 9,
  ],
  [
    'Invert replay 16 MP',
    { version: 1, filters: [{ id: 'i', type: 'adjustment.invert', enabled: true }] },
    MP16,
    759 / 9,
  ],
  // The Gaussian Blur dialog, "of which the processor" (preview 4 MP, Apply 16 MP).
  ['Gaussian r1 4 MP', v2({ type: 'blur.gaussian', params: { radius: 1 } }), MP4, 30],
  ['Gaussian r4 4 MP', v2({ type: 'blur.gaussian', params: { radius: 4 } }), MP4, 33],
  ['Gaussian r16 4 MP', v2({ type: 'blur.gaussian', params: { radius: 16 } }), MP4, 36],
  ['Gaussian r64 4 MP', v2({ type: 'blur.gaussian', params: { radius: 64 } }), MP4, 66],
  ['Gaussian r1 16 MP', v2({ type: 'blur.gaussian', params: { radius: 1 } }), MP16, 105],
  ['Gaussian r4 16 MP', v2({ type: 'blur.gaussian', params: { radius: 4 } }), MP16, 106],
  ['Gaussian r16 16 MP', v2({ type: 'blur.gaussian', params: { radius: 16 } }), MP16, 122],
  ['Gaussian r64 16 MP', v2({ type: 'blur.gaussian', params: { radius: 64 } }), MP16, 212],
  // Unsharp Mask and High Pass (PEWORK-246 processor bench).
  ['Gaussian r2.5 sq4', v2({ type: 'blur.gaussian', params: { radius: 2.5 } }), SQ4, 34],
  ['Gaussian r64 sq4', v2({ type: 'blur.gaussian', params: { radius: 64 } }), SQ4, 60],
  ['Gaussian r2.5 sq16', v2({ type: 'blur.gaussian', params: { radius: 2.5 } }), SQ16, 115],
  ['Gaussian r64 sq16', v2({ type: 'blur.gaussian', params: { radius: 64 } }), SQ16, 245],
  [
    'Unsharp 100 r2.5 sq4',
    v2({ type: 'sharpen.unsharp-mask', params: { amount: 100, radius: 2.5, threshold: 0 } }),
    SQ4,
    48,
  ],
  [
    'Unsharp 300 r2.5 sq4',
    v2({ type: 'sharpen.unsharp-mask', params: { amount: 300, radius: 2.5, threshold: 0 } }),
    SQ4,
    49,
  ],
  [
    'Unsharp 100 r64 sq4',
    v2({ type: 'sharpen.unsharp-mask', params: { amount: 100, radius: 64, threshold: 0 } }),
    SQ4,
    79,
  ],
  [
    'Unsharp 100 r2.5 sq16',
    v2({ type: 'sharpen.unsharp-mask', params: { amount: 100, radius: 2.5, threshold: 0 } }),
    SQ16,
    194,
  ],
  [
    'Unsharp 300 r2.5 sq16',
    v2({ type: 'sharpen.unsharp-mask', params: { amount: 300, radius: 2.5, threshold: 0 } }),
    SQ16,
    206,
  ],
  [
    'Unsharp 100 r64 sq16',
    v2({ type: 'sharpen.unsharp-mask', params: { amount: 100, radius: 64, threshold: 0 } }),
    SQ16,
    285,
  ],
  ['High Pass r2.5 sq4', v2({ type: 'other.high-pass', params: { radius: 2.5 } }), SQ4, 50],
  ['High Pass r64 sq4', v2({ type: 'other.high-pass', params: { radius: 64 } }), SQ4, 72],
  ['High Pass r2.5 sq16', v2({ type: 'other.high-pass', params: { radius: 2.5 } }), SQ16, 153],
  ['High Pass r64 sq16', v2({ type: 'other.high-pass', params: { radius: 64 } }), SQ16, 283],
];

/*
 * The sliced studio filters' reference, seconds per megapixel (ADR 0005 PEWORK-248 table, Node 24, loaded M3 Pro).
 * The model is `studio-bands.ts`'s own and leans slow by design; the stated tolerance is 35 %. Only the kernel is
 * compared (the table times the util alone), so the processor base is subtracted.
 */
const STUDIO_TOLERANCE = 0.35;
const STUDIO_CELLS: ReadonlyArray<[string, { type: string; params: Record<string, number> }, number]> = [
  ['Median r2 1 MP', { type: 'noise.median', params: { radius: 2 } }, 0.57],
  ['Median r10 1 MP', { type: 'noise.median', params: { radius: 10 } }, 0.63],
  ['Median r10 4 MP', { type: 'noise.median', params: { radius: 10 } }, 0.78],
  ['Median r100 1 MP', { type: 'noise.median', params: { radius: 100 } }, 2.2],
  ['Median r100 4 MP', { type: 'noise.median', params: { radius: 100 } }, 3.7],
  ['Dust r1 1 MP', { type: 'noise.dust-and-scratches', params: { radius: 1, threshold: 0 } }, 0.52],
  ['Dust r16 1 MP', { type: 'noise.dust-and-scratches', params: { radius: 16, threshold: 0 } }, 0.73],
  ['Dust r16 4 MP', { type: 'noise.dust-and-scratches', params: { radius: 16, threshold: 0 } }, 0.91],
  ['Surface r5 1 MP', { type: 'blur.surface', params: { radius: 5, threshold: 30 } }, 1.15],
  ['Surface r16 1 MP', { type: 'blur.surface', params: { radius: 16, threshold: 30 } }, 10.7],
  ['Surface r16 4 MP', { type: 'blur.surface', params: { radius: 16, threshold: 30 } }, 13.8],
];

describe('the cost model is pinned to ADR 0005', () => {
  it.each(GPU_CELLS)('%s within 25 %', (_name, stack, pixels, measured) => {
    const estimate = ms(stack, pixels);
    expect(Math.abs(estimate - measured) / measured).toBeLessThanOrEqual(GPU_TOLERANCE);
  });

  it.each(STUDIO_CELLS)('%s within 35 % (seconds per megapixel)', (_name, entry, secondsPerMp) => {
    const estimate = estimateReplayMs(v2(entry), 1_000_000, GPU);
    if (!estimate.ok) throw new Error(estimate.detail);
    const kernel = estimate.ms - estimate.processorMs;
    expect(Math.abs(kernel / 1000 - secondsPerMp) / secondsPerMp).toBeLessThanOrEqual(STUDIO_TOLERANCE);
  });

  /*
   * Reduce Color Fringing (PEWORK-1039) is not in ADR 0005: its reference is the DF-3 runner timings (M3 Pro, Browser
   * pane, the `defringe` call alone, worst-case image), as [low, high] ms per cell. The entry's own term
   * (estimate minus the processor) is at or above each cell's low end and at most 6 % over its high end.
   */
  const FRINGE = (fringeWidth: number, reach: number) =>
    v2({ type: 'other.fringe-reduction', params: { purpleAmount: 100, greenAmount: 100, fringeWidth, reach } });
  it.each([
    ['1 MP reach 4', 1_000_000, 4, 13, 17],
    ['1 MP reach 8', 1_000_000, 8, 22, 22],
    ['4 MP reach 4', 4_000_000, 4, 44, 53],
    ['4 MP reach 8', 4_000_000, 8, 85, 99],
  ] as const)(
    'Reduce Color Fringing %s: the entry term covers the DF-3 runner cell',
    (_name, pixels, reach, low, high) => {
      const estimate = estimateReplayMs(FRINGE(1, reach), pixels, GPU);
      if (!estimate.ok) throw new Error(estimate.detail);
      const entry = estimate.ms - estimate.processorMs;
      expect(entry).toBeGreaterThanOrEqual(low);
      expect(entry).toBeLessThanOrEqual(high * 1.06);
    }
  );

  it('Reduce Color Fringing: 0 ms/MP + 2 ms/MP per halo pixel, so 25 MP at the widest halo is 600 ms plus the processor', () => {
    expect(ADR0005_REFERENCE_COST_MODEL.gpu['other.fringe-reduction']).toEqual({ msPerMp: 0, msPerMpPerHaloPx: 2 });
    // Halo 12 (width 3, reach 8): 25 * 2 * 12 = 600; the processor 4.3 + 25 * 4.5 = 116.8.
    expect(ms(FRINGE(3, 8), 25_000_000)).toBeCloseTo(716.8, 9);
    expect(replayFreezeVerdict({ stack: FRINGE(3, 8), pixels: 25_000_000, backend: GPU }).ok).toBe(true);
  });

  it('names a cost for exactly the registry entries with a GPU form', () => {
    const gpuTypes = registeredFilterTypes().filter((type) => {
      const definition = getFilterDefinition(type);
      return definition.algorithms[definition.algo]?.gpu !== undefined;
    });
    expect([...GPU_COSTED_FILTER_TYPES].sort()).toEqual([...gpuTypes].sort());
  });
});

describe('estimateReplayMs: exact arithmetic', () => {
  const model: FilterCostModel = {
    processorFixedMs: 0,
    processorBaseMsPerMp: 10,
    gpu: {
      'adjustment.invert': { msPerMp: 1, msPerMpPerHaloPx: 0 },
      'blur.gaussian': { msPerMp: 2, msPerMpPerHaloPx: 0.5 },
      'sharpen.unsharp-mask': { msPerMp: 3, msPerMpPerHaloPx: 0.5 },
      'other.high-pass': { msPerMp: 4, msPerMpPerHaloPx: 0.5 },
      'other.fringe-reduction': { msPerMp: 5, msPerMpPerHaloPx: 0.25 },
    },
  };
  const backend = { gpu: 'available', model };

  it('a Reduce Color Fringing step costs MP * (msPerMp + slope * its halo), from its own coefficients', () => {
    // 2 MP: base 20; defaults halo 7: 2 * (5 + 1.75) = 13.5. Width 3, reach 8, halo 12: 2 * (5 + 3) = 16.
    const step = (fringeWidth: number, reach: number) =>
      v2({ type: 'other.fringe-reduction', params: { purpleAmount: 100, greenAmount: 100, fringeWidth, reach } });
    expect(estimateReplayMs(step(1, 4), 2_000_000, backend)).toMatchObject({ ok: true, ms: 33.5, processorMs: 20 });
    expect(estimateReplayMs(step(3, 8), 2_000_000, backend)).toMatchObject({ ok: true, ms: 36 });
    expect(estimateReplayMs(step(1, 4), 2_000_000, backend)).toMatchObject({
      steps: [{ type: 'other.fringe-reduction', kind: 'gpu', ms: 13.5 }],
    });
    // It replays only on the GPU: with none it is needs-gpu, never a CPU time.
    expect(estimateReplayMs(step(1, 4), 5, { gpu: 'unavailable', model })).toMatchObject({
      ok: false,
      reason: 'needs-gpu',
      detail: 'Reduce Color Fringing replays only on the GPU, and none is available',
    });
    // A model without its coefficient is not a model.
    const { 'other.fringe-reduction': _drop, ...without } = model.gpu;
    expect(readFilterCostModel({ ...model, gpu: without })).toMatch(/gpu\.other\.fringe-reduction is missing/);
  });

  it('one processor base per step plus each enabled entry', () => {
    // 2 MP: base 20; invert 2; Gaussian r=1 (halo 3): 2 * (2 + 1.5) = 7; disabled High Pass: nothing.
    const stack = v2(
      { type: 'adjustment.invert', params: {} },
      { type: 'blur.gaussian', params: { radius: 1 } },
      { type: 'other.high-pass', params: { radius: 1 }, enabled: false }
    );
    const estimate = estimateReplayMs(stack, 2_000_000, backend);
    expect(estimate).toMatchObject({ ok: true, ms: 29, processorMs: 20 });
  });

  it('the fixed per-call term is paid once per step, whatever the size, and not by an empty stack', () => {
    const fixed = { gpu: 'available', model: { ...model, processorFixedMs: 7 } };
    const two = v2({ type: 'adjustment.invert', params: {} }, { type: 'adjustment.invert', params: {} });
    // 2 MP: fixed 7 + base 20, two Inverts 2 + 2.
    expect(estimateReplayMs(two, 2_000_000, fixed)).toMatchObject({ ok: true, ms: 31, processorMs: 27 });
    // One pixel: the fixed term dominates.
    expect(ms(v2({ type: 'adjustment.invert', params: {} }), 1, fixed)).toBeCloseTo(7 + 1e-5 + 1e-6, 12);
    expect(estimateReplayMs(v2(), 2_000_000, fixed)).toMatchObject({ ok: true, ms: 0 });
  });

  it('the cost model needs a valid fixed term and has no unknown keys', () => {
    const { processorFixedMs: _drop, ...missing } = model;
    expect(readFilterCostModel(missing)).toMatch(/processorFixedMs/);
    expect(readFilterCostModel({ ...model, processorFixedMs: Number.NaN })).toMatch(/processorFixedMs/);
    expect(readFilterCostModel({ ...model, processorFixedMs: -1 })).toMatch(/processorFixedMs/);
    expect(readFilterCostModel({ ...model, processorMsPerCall: 1 })).toMatch(/unknown cost model key/);
    const gaussian = { ...model.gpu['blur.gaussian'], msPerTap: 1 };
    expect(readFilterCostModel({ ...model, gpu: { ...model.gpu, 'blur.gaussian': gaussian } })).toMatch(
      /unknown key gpu\.blur\.gaussian\.msPerTap/
    );
    expect(readFilterCostModel({ ...model, processorFixedMs: 4.3 })).toMatchObject({ processorFixedMs: 4.3 });
  });

  it('a studio step costs the registry estimate (studioFilterEstimateMs), Median r=1 is 622 ns per pixel', () => {
    expect(ms(v2({ type: 'noise.median', params: { radius: 1 } }), 1_000_000, backend)).toBeCloseTo(10 + 622, 9);
  });

  it('an empty stack costs nothing; a GPU step with no GPU is needs-gpu; Box Blur is unmodelled', () => {
    expect(estimateReplayMs(v2(), 5, backend)).toMatchObject({ ok: true, ms: 0 });
    expect(
      estimateReplayMs(v2({ type: 'blur.gaussian', params: { radius: 1 } }), 5, { gpu: 'unavailable', model })
    ).toMatchObject({
      ok: false,
      reason: 'needs-gpu',
    });
    expect(
      estimateReplayMs(v2({ type: 'noise.median', params: { radius: 1 } }), 5, { gpu: 'unavailable', model })
    ).toMatchObject({ ok: true });
    expect(estimateReplayMs(v2({ type: 'blur.box', params: { radius: 1 } }), 5, backend)).toMatchObject({
      ok: false,
      reason: 'unmodelled-filter',
    });
  });

  it.each([
    ['pixels 0', v2(), 0, backend],
    ['pixels fractional', v2(), 1.5, backend],
    ['backend not an object', v2(), 1, null],
    ['backend gpu unknown', v2(), 1, { gpu: 'maybe', model }],
    ['negative coefficient', v2(), 1, { gpu: 'available', model: { ...model, processorBaseMsPerMp: -1 } }],
    [
      'missing filter cost',
      v2(),
      1,
      { gpu: 'available', model: { ...model, gpu: { 'blur.gaussian': model.gpu['blur.gaussian'] } } },
    ],
    [
      'extra filter cost',
      v2(),
      1,
      { gpu: 'available', model: { ...model, gpu: { ...model.gpu, 'blur.box': { msPerMp: 1, msPerMpPerHaloPx: 0 } } } },
    ],
    ['malformed stack', { version: 2 }, 1, backend],
    ['17 entries', v2(...Array.from({ length: 17 }, () => ({ type: 'adjustment.invert', params: {} }))), 1, backend],
  ])('%s is invalid-request', (_name, stack, pixels, back) => {
    expect(estimateReplayMs(stack, pixels, back)).toMatchObject({ ok: false, reason: 'invalid-request' });
  });

  it('an accessor in the backend is refused without being called', () => {
    const get = vi.fn(() => model);
    const back = { gpu: 'available' };
    Object.defineProperty(back, 'model', { get, enumerable: true });
    expect(estimateReplayMs(v2(), 1, back)).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(get).not.toHaveBeenCalled();
  });
});

describe('replayFreezeVerdict: the 2 s ceiling', () => {
  // 1000 ms per MP of processor base only: an Invert step on p pixels costs exactly p / 1000 ms.
  const model: FilterCostModel = {
    processorFixedMs: 0,
    processorBaseMsPerMp: 1000,
    gpu: Object.fromEntries(
      GPU_COSTED_FILTER_TYPES.map((t) => [t, { msPerMp: 0, msPerMpPerHaloPx: 0 }])
    ) as FilterCostModel['gpu'],
  };
  const backend = { gpu: 'available', model };
  const invert = v2({ type: 'adjustment.invert', params: {} });

  it('is 2000 ms', () => expect(REPLAY_FREEZE_CEILING_MS).toBe(2000));

  it.each([
    [1_999_999, true],
    [2_000_000, true],
    [2_000_001, false],
  ])('%i pixels (%s)', (pixels, admitted) => {
    const verdict = replayFreezeVerdict({ stack: invert, pixels, backend });
    expect(verdict.ok).toBe(admitted);
    if (!admitted) {
      expect(verdict).toMatchObject({ reason: 'over-replay-freeze-ceiling', ceilingMs: 2000 });
      expect((verdict as { message: string }).message).toContain('estimate');
    }
  });

  it('a checkpoint lifts the ceiling', () => {
    expect(replayFreezeVerdict({ stack: invert, pixels: 9_000_000, backend, hasCheckpoint: true })).toMatchObject({
      ok: true,
      checkpointed: true,
    });
  });

  it('Surface Blur r=16 on 12 MP is refused at OK with the reference model; Median r=1 on 1 MP is not', () => {
    const surface = replayFreezeVerdict({
      stack: v2({ type: 'blur.surface', params: { radius: 16, threshold: 30 } }),
      pixels: 12_000_000,
      backend: GPU,
      label: 'Surface Blur',
    });
    expect(surface).toMatchObject({ ok: false, reason: 'over-replay-freeze-ceiling' });
    expect((surface as { message: string }).message).toMatch(/^Surface Blur .* estimated \d+ s/);
    expect(
      replayFreezeVerdict({
        stack: v2({ type: 'noise.median', params: { radius: 1 } }),
        pixels: 1_000_000,
        backend: GPU,
      }).ok
    ).toBe(true);
  });

  it('a single GPU step at the 25 MP cap stays under the ceiling with the reference model', () => {
    const worst = v2({ type: 'sharpen.unsharp-mask', params: { amount: 500, radius: 64, threshold: 0 } });
    const verdict = replayFreezeVerdict({ stack: worst, pixels: 25_000_000, backend: GPU });
    expect(verdict.ok).toBe(true);
    // 4.3 + 25 MP * (4.5 + 5.9 + 0.038 * 192) = 446.7 ms: the figure the brief states, within 1 %.
    const estimate = ms(worst, 25_000_000);
    expect(Math.abs(estimate - 446.7) / 446.7).toBeLessThanOrEqual(0.01);
  });

  it('hostile input is a typed refusal', () => {
    expect(replayFreezeVerdict(null as never)).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(replayFreezeVerdict({ stack: invert, pixels: 1, backend, hasCheckpoint: 'yes' })).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
  });
});
