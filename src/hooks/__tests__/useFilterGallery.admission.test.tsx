import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { useFilterGallery } from '../useFilterGallery.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import type { GpuLifecycleSnapshot } from '../../filters/gpu-runner-lifecycle.ts';
import { setFilterBudgetProfile } from '../../filters/filter-admission.ts';
import { filterBudgetDigest } from '../../filters/filter-budget-profile.ts';
import { installFilterBudgetProfile } from '../../filters/filter-budget-startup.ts';
import { planFilterStackPeak } from '../../filters/filter-memory-plan.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { requireGpuForRaster } from '../../filters/gpu-filter-dispatch.ts';
import { FINGERPRINT, RECEIPT, profileFor } from '../../filters/__tests__/filter-budget-fixtures.ts';

/**
 * PEWORK-1033 (FLT-WIRE1): the Filter Gallery checks the GPU (from the lifecycle, as the dialog does) and asks
 * `admitFilterStack` before a preview and before Apply, so a stack that cannot run is refused with its reason
 * before anything is staged. A run that fails on the GPU reports its own reason (`withGpuRunScope`), not the
 * generic `preview-failed`. A `blocked` GPU disables Apply in advance with that reason.
 */

const updateLayerByTool = vi.hoisted(() => vi.fn(async (): Promise<boolean> => true));
const tempUpdateLayer = vi.hoisted(() => vi.fn((): boolean => true));
const cancelLayerPreview = vi.hoisted(() => vi.fn());
const stageProcessorInput = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => {
  const state = {
    layers: {} as Record<string, unknown>,
    activeLayerId: null as string | null,
    selections: [] as unknown[],
    activeSelectionId: null as string | null,
    previewLayers: { current: {} as Record<string, unknown> },
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 3,
  };
  return Object.assign(state, { getCurrentState: () => state });
});

/** The GPU lifecycle the hook subscribes to; the test moves it. */
const lifecycle = vi.hoisted(() => ({
  snapshot: { state: 'unknown', reason: null, creations: [], failedCreations: 0 } as unknown as GpuLifecycleSnapshot,
  listeners: new Set<(snapshot: GpuLifecycleSnapshot) => void>(),
}));
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  const { oracleWebGL2Runner } = await import('../../__tests__/fixtures/oracle-webgl2-runner.ts');
  return {
    ...actual,
    getWebGL2FilterRunner: () => oracleWebGL2Runner(actual),
    getGpuState: () => lifecycle.snapshot,
    subscribeGpuState: (listener: (snapshot: GpuLifecycleSnapshot) => void) => {
      lifecycle.listeners.add(listener);
      return () => lifecycle.listeners.delete(listener);
    },
  };
});

const admission = vi.hoisted(() => ({ spy: null as MockInstance | null }));
vi.mock('../../filters/filter-admission.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/filter-admission.ts')>();
  const spy = vi.fn(actual.admitFilterStack);
  admission.spy = spy as unknown as MockInstance;
  return { ...actual, admitFilterStack: spy };
});

/** When set, Apply finds this record reusable: it publishes it and runs no processor. */
const reuse = vi.hoisted(() => ({ record: null as unknown }));
vi.mock('../filter-gallery-draft.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../filter-gallery-draft.ts')>();
  return {
    ...actual,
    reusableDraftPreview: (...args: Parameters<typeof actual.reusableDraftPreview>) =>
      (reuse.record as ReturnType<typeof actual.reusableDraftPreview>) ?? actual.reusableDraftPreview(...args),
  };
});

vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool, tempUpdateLayer, cancelLayerPreview }),
}));
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>()),
  stageProcessorInput,
  // The filter hooks ask only for the staged frame; one double counts and fails both.
  describeProcessorStaging: stageProcessorInput,
}));

const SIDE = 10;
const N = SIDE * SIDE;
const pos = { x: 0, y: 0, width: SIDE, height: SIDE };
const layer = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: id,
  bitmap: { width: SIDE, height: SIDE },
  tmpCanvas: null,
  isBedrock: false,
  visible: true,
  locked: false,
  opacity: 1,
  blendMode: 'source-over',
  order: 0,
  pos,
  presentationBounds: null,
  operations: [],
  ...overrides,
});
const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };
const selection = { id: 'sel-1', isActive: true, points: [[{ x: 0, y: 0 }]] };

let gpu: { available: boolean; maxSide: number | null } = { available: true, maxSide: 16384 };

const renderGallery = () =>
  renderHook(() =>
    useFilterGallery({
      gpuAvailable: () => gpu.available,
      gpuMaxSide: () => gpu.maxSide,
      gpuState: () => lifecycle.snapshot,
    })
  );

const setLifecycle = (state: GpuLifecycleSnapshot['state'], reason: GpuLifecycleSnapshot['reason']) => {
  lifecycle.snapshot = { ...lifecycle.snapshot, state, reason } as GpuLifecycleSnapshot;
  for (const listener of lifecycle.listeners) listener(lifecycle.snapshot);
};

function install(limits: Record<string, number>) {
  const base = profileFor([RECEIPT]);
  const profile = { ...base, limits: { ...base.limits, ...limits } };
  const installed = installFilterBudgetProfile({
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts: [RECEIPT],
    observedFingerprint: FINGERPRINT,
  });
  if (!installed.installed) throw new Error(`${installed.kind}: ${installed.detail}`);
}

const admissionCalls = () => admission.spy!.mock.calls.map((call) => call[0] as Record<string, unknown>);
const codeOf = (result: RasterCommandResult) => (result.ok ? null : result.refusal.code);

beforeEach(() => {
  vi.clearAllMocks();
  clearCommandStatus();
  reuse.record = null;
  setFilterBudgetProfile(null);
  gpu = { available: true, maxSide: 16384 };
  lifecycle.snapshot = {
    state: 'unknown',
    reason: null,
    creations: [],
    failedCreations: 0,
  } as unknown as GpuLifecycleSnapshot;
  lifecycle.listeners.clear();
  updateLayerByTool.mockResolvedValue(true);
  tempUpdateLayer.mockReturnValue(true);
  stageProcessorInput.mockImplementation((staged: { pos: typeof pos }) => ({ bounds: { ...staged.pos } }));
  storeState.layers = { a: layer('a') };
  storeState.activeLayerId = 'a';
  storeState.selections = [];
  storeState.activeSelectionId = null;
  storeState.previewLayers.current = {};
});

afterEach(() => {
  clearCommandStatus();
  setFilterBudgetProfile(null);
});

// Hand-computed plan of a v1 Invert stack of one on 10 x 10, no selection (brief "The plan"): GPU source 4N +
// min(k, 2) x 4N + pack 4N = 12N; CPU processor 12N + readback 4N = 16N. Time: 4.3 + MP x 4.5 (Invert adds 0).
const STACK_GPU = 12 * N; // 1,200
const STACK_CPU = 16 * N; // 1,600
const STACK_MS = 4.3 + (N / 1e6) * 4.5;

describe('the oracle figures match the planner', () => {
  it('a v1 Invert stack of one on 10 x 10 plans 12N GPU and 16N CPU bytes', () => {
    expect(planFilterStackPeak({ stack: invertStack, width: SIDE, height: SIDE, hasSelection: false })).toMatchObject({
      ok: true,
      gpuBytes: STACK_GPU,
      cpuBytes: STACK_CPU,
    });
  });
});

describe('where the Gallery asks admission', () => {
  it('a preview asks as a preview and Apply as a commit, with the live GPU and the installed profile', async () => {
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    expect(admissionCalls()).toEqual([
      {
        stack: invertStack,
        width: SIDE,
        height: SIDE,
        hasSelection: false,
        profile: null,
        live: { gpuState: 'available', maxTextureSize: 16384 },
        purpose: 'preview',
      },
    ]);
    admission.spy!.mockClear();
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(applied).toEqual({ ok: true });
    expect(admissionCalls().map((call) => call.purpose)).toEqual(['commit']);
  });

  it('an unknown texture limit is passed as null, and the preview runs', () => {
    gpu.maxSide = null;
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    expect(admissionCalls()[0]).toMatchObject({ live: { gpuState: 'available', maxTextureSize: null } });
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
  });

  it('a selection is passed as one', () => {
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    expect(admissionCalls()[0]).toMatchObject({ hasSelection: true });
  });

  it('an empty or all-hidden stack asks nothing', () => {
    const { result } = renderGallery();
    act(() => void result.current.previewStack({ version: 1, filters: [] }));
    act(
      () =>
        void result.current.previewStack({
          version: 1,
          filters: [{ id: 'f1', type: 'adjustment.invert', enabled: false }],
        })
    );
    expect(admissionCalls()).toEqual([]);
  });
});

describe('no GPU: refused before anything is staged', () => {
  it('with no runner the preview and Apply are needs-gpu with the Gallery sentence; nothing runs or stages', async () => {
    gpu.available = false;
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
    const { result } = renderGallery();
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(previewed).toEqual({
      ok: false,
      refusal: {
        code: 'needs-gpu',
        message:
          'Filter Gallery needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.',
      },
    });
    expect(result.current.status?.code).toBe('needs-gpu');
    expect(tempUpdateLayer).not.toHaveBeenCalled();
    expect(stageProcessorInput, 'the selection was not staged').not.toHaveBeenCalled();
    // Apply stages the selection to build the args it compares with the draft's (to know whether it can publish
    // the preview's record without running anything), so it is asked here without one.
    storeState.selections = [];
    storeState.activeSelectionId = null;
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(codeOf(applied)).toBe('needs-gpu');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('a side over the texture limit is refused before it runs', () => {
    gpu.maxSide = SIDE - 1;
    const { result } = renderGallery();
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(codeOf(previewed)).toBe('needs-gpu');
    expect(tempUpdateLayer).not.toHaveBeenCalled();
    gpu.maxSide = SIDE;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(previewed).toEqual({ ok: true });
  });

  it('a blocked GPU disables Apply in advance with its reason, and the Gallery follows the lifecycle', () => {
    const { result } = renderGallery();
    expect(result.current.refusal).toBeNull();
    act(() => setLifecycle('blocked', 'context-lost'));
    expect(result.current.refusal).toEqual({
      code: 'needs-gpu',
      message:
        'Filter Gallery needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.',
    });
    expect(result.current.status).toEqual(result.current.refusal);
    act(() => setLifecycle('available', null));
    expect(result.current.refusal).toBeNull();
  });

  it('a lost or restoring GPU is not refused in advance: the next run asks again', () => {
    const { result } = renderGallery();
    act(() => setLifecycle('lost', 'context-lost'));
    expect(result.current.refusal).toBeNull();
  });
});

describe('a run that fails on the GPU reports its own reason', () => {
  it('a preview whose processor refuses on the GPU is needs-gpu, not preview-failed', () => {
    tempUpdateLayer.mockImplementation(() => {
      try {
        requireGpuForRaster(20000, 1);
      } catch {
        return false;
      }
      return true;
    });
    const { result } = renderGallery();
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(previewed).toMatchObject({ ok: false, refusal: { code: 'needs-gpu' } });
    expect((previewed as { refusal: { message: string } }).refusal.message).toMatch(/texture limit/);
  });

  it('a preview that fails for another reason is still preview-failed', () => {
    tempUpdateLayer.mockReturnValue(false);
    const { result } = renderGallery();
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(codeOf(previewed)).toBe('preview-failed');
  });

  it('an Apply whose processor refuses on the GPU is needs-gpu, not commit-refused', async () => {
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    updateLayerByTool.mockImplementation(() => {
      try {
        requireGpuForRaster(20000, 1);
      } catch {
        return Promise.resolve(false);
      }
      return Promise.resolve(true);
    });
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(codeOf(applied)).toBe('needs-gpu');
  });
});

describe.each([
  { limit: 'maxGpuBytesPerRun', need: STACK_GPU, code: 'over-memory-budget', step: 1 },
  { limit: 'maxCpuBytesPerRun', need: STACK_CPU, code: 'over-memory-budget', step: 1 },
  { limit: 'maxLiveSide', need: SIDE, code: 'over-memory-budget', step: 1 },
  { limit: 'maxStackMs', need: STACK_MS, code: 'over-time-budget', step: 0.001 },
])('$limit at the budget boundary, through the Gallery', ({ limit, need, code, step }) => {
  it(`budget - 1 refuses the preview and Apply with ${code}, before anything runs`, async () => {
    install({ [limit]: need - step });
    const { result } = renderGallery();
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(codeOf(previewed)).toBe(code);
    expect(result.current.status?.code).toBe(code);
    expect(tempUpdateLayer).not.toHaveBeenCalled();
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(codeOf(applied)).toBe(code);
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it.each([
    ['budget', need],
    ['budget + 1', need + step],
  ])('%s admits the preview and Apply', async (_name, value) => {
    install({ [limit]: value });
    const { result } = renderGallery();
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(previewed).toEqual({ ok: true });
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(applied).toEqual({ ok: true });
    expect(updateLayerByTool).toHaveBeenCalledTimes(1);
  });
});

describe('review fixes', () => {
  it('Apply that publishes its preview runs nothing, so it is not refused when the GPU went away after the preview', async () => {
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    gpu.available = false;
    reuse.record = { toolArgs: { toolName: 'filter', stack: invertStack } };
    admission.spy!.mockClear();
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(applied).toEqual({ ok: true });
    expect(admissionCalls()).toEqual([]);
    expect(updateLayerByTool).toHaveBeenCalledWith(
      expect.objectContaining({ expectedPreview: expect.objectContaining({ record: reuse.record }) })
    );
  });

  it('Apply that recomputes is refused when the GPU went away after the preview, and asks admission as a commit', async () => {
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    gpu.available = false;
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(codeOf(applied)).toBe('needs-gpu');
    expect(result.current.status?.code).toBe('needs-gpu');
    expect(updateLayerByTool).not.toHaveBeenCalled();
    gpu.available = true;
    admission.spy!.mockClear();
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(applied).toEqual({ ok: true });
    expect(admissionCalls().map((call) => call.purpose)).toEqual(['commit']);
  });

  it("the render's refusal reads the injected gpuState, as the runs do", () => {
    const blocked = { ...lifecycle.snapshot, state: 'blocked', reason: 'no-webgl2' } as GpuLifecycleSnapshot;
    const { result } = renderHook(() =>
      useFilterGallery({ gpuAvailable: () => true, gpuMaxSide: () => 16384, gpuState: () => blocked })
    );
    expect(lifecycle.snapshot.state, 'the module lifecycle says nothing').toBe('unknown');
    expect(result.current.refusal?.code).toBe('needs-gpu');
    expect(result.current.refusal?.message).toMatch(/^Filter Gallery needs the GPU/);
  });
});

describe('the status follows the latest answer', () => {
  it('a budget refusal replaces a GPU failure, and an admitted preview clears it', () => {
    tempUpdateLayer.mockReturnValueOnce(false);
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    expect(result.current.status?.code).toBe('preview-failed');
    install({ maxLiveSide: SIDE - 1 });
    act(() => void result.current.previewStack(invertStack));
    expect(result.current.status?.code).toBe('over-memory-budget');
    installFilterBudgetProfile(null);
    act(() => void result.current.previewStack(invertStack));
    expect(result.current.status).toBeNull();
    expect(tempUpdateLayer).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// PEWORK-1033 review: gaps the first slice's tests leave open (a gate that is never told about the selection at Apply,
// a refused Apply that disturbs the preview, a run failure while the lifecycle is blocked, every lifecycle state).

// A well-formed selection: the commit stages it (`getSelectionProcessorSnapshot`), where the file's one-point
// `selection` is enough only for runs that are refused before staging.
const validSelection = {
  id: 'sel-1',
  isActive: true,
  pos,
  points: [
    [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ],
  ],
};
const selectedStack = (): void => {
  storeState.selections = [validSelection];
  storeState.activeSelectionId = 'sel-1';
};

describe('Apply asks the gate about the selection too (review)', () => {
  // With a selection the planner adds the mask and building it: the v1 Invert stack on 10 x 10 needs 2,200 CPU bytes
  // instead of 1,600.
  it('a recomputing Apply is admitted as a commit WITH its selection, and the budget bites on the mask', async () => {
    expect(planFilterStackPeak({ stack: invertStack, width: SIDE, height: SIDE, hasSelection: true })).toMatchObject({
      ok: true,
      cpuBytes: STACK_CPU + 600,
    });
    install({ maxCpuBytesPerRun: STACK_CPU });
    const { result } = renderGallery();
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(previewed, 'no selection: the budget is exactly met').toEqual({ ok: true });

    selectedStack();
    admission.spy!.mockClear();
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(admissionCalls().at(-1)).toMatchObject({ purpose: 'commit', hasSelection: true });
    expect(codeOf(applied)).toBe('over-memory-budget');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });
});

// PEWORK-2114: a packed mask is decoded whole, however much of it lies off the layer.
describe('the gate is told a raster selection mask, whose decoded bytes count', () => {
  const side = 80;
  const packed = encodeRasterSelectionMask(new Uint8Array(side * side).fill(1), side, side, {
    x: 0,
    y: 0,
    width: side,
    height: side,
  })!;
  const selectedRaster = (): void => {
    storeState.selections = [{ ...validSelection, rasterMask: packed }];
    storeState.activeSelectionId = 'sel-1';
  };
  // Enough for any selection without a packed mask, not for this mask's 800 bytes on top.
  const withoutMask = STACK_CPU + 600;

  it('at preview', () => {
    selectedRaster();
    install({ maxCpuBytesPerRun: withoutMask });
    const { result } = renderGallery();
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(admissionCalls().at(-1)).toMatchObject({ rasterMask: { width: side, height: side }, purpose: 'preview' });
    expect(codeOf(previewed)).toBe('over-memory-budget');
    expect(tempUpdateLayer).not.toHaveBeenCalled();
  });

  it('at a recomputing Apply', async () => {
    install({ maxCpuBytesPerRun: withoutMask });
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    selectedRaster();
    admission.spy!.mockClear();
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(admissionCalls().at(-1)).toMatchObject({ rasterMask: { width: side, height: side }, purpose: 'commit' });
    expect(codeOf(applied)).toBe('over-memory-budget');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });
});

describe('a refused Apply leaves the draft alone (review)', () => {
  it('keeps the draft preview in place and the next Apply works: nothing released, nothing stuck in flight', async () => {
    const record = { baseLayer: storeState.layers.a, toolArgs: { toolName: 'filter', stack: invertStack }, layer: {} };
    tempUpdateLayer.mockImplementation(() => {
      storeState.previewLayers.current.a = record;
      return true;
    });
    const { result } = renderGallery();
    act(() => void result.current.previewStack(invertStack));
    expect(storeState.previewLayers.current.a).toBe(record);

    // The record has no usable raster, so Apply recomputes; the GPU is gone, so the gate refuses it.
    gpu.available = false;
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(codeOf(applied)).toBe('needs-gpu');
    expect(cancelLayerPreview, 'a refusal does not remove the preview the user is looking at').not.toHaveBeenCalled();
    expect(storeState.previewLayers.current.a).toBe(record);
    expect(updateLayerByTool).not.toHaveBeenCalled();

    gpu.available = true;
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(applied, 'the refused Apply left no in-flight lock behind').toEqual({ ok: true });
    expect(updateLayerByTool).toHaveBeenCalledTimes(1);
  });
});

describe('a run that fails on the GPU while the lifecycle is blocked says so (review)', () => {
  it('the blocked wording is used for the run failure, as for the render refusal', () => {
    const { result } = renderGallery();
    act(() => setLifecycle('blocked', 'no-webgl2'));
    tempUpdateLayer.mockImplementation(() => {
      try {
        requireGpuForRaster(20000, 1);
      } catch {
        return false;
      }
      return true;
    });
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(previewed).toMatchObject({ ok: false, refusal: { code: 'needs-gpu' } });
    expect((previewed as { refusal: { message: string } }).refusal.message).toMatch(/Reload the page/);
  });
});

describe('Apply is disabled ahead of time for exactly one lifecycle state (review)', () => {
  it.each([
    ['unknown', false],
    ['available', false],
    ['lost', false],
    ['restoring', false],
    ['blocked', true],
  ] as const)('%s -> disabled: %s', (state, disabled) => {
    const { result } = renderGallery();
    act(() => setLifecycle(state, state === 'blocked' ? 'context-lost' : null));
    expect(result.current.refusal?.code ?? null).toBe(disabled ? 'needs-gpu' : null);
  });
});
