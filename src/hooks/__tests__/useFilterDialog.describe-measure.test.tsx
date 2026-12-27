import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { forgetFilterDialogParamsForTests, useFilterDialog, type PreviewScheduler } from '../useFilterDialog.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import type { FilterRaster, RegisteredFilterType } from '../../filters/filter-registry.ts';
import { setFilterBudgetProfile } from '../../filters/filter-admission.ts';
import { filterBudgetDigest } from '../../filters/filter-budget-profile.ts';
import { installFilterBudgetProfile } from '../../filters/filter-budget-startup.ts';
import { requireGpuForRaster } from '../../filters/gpu-filter-dispatch.ts';
import { resetWebGL2FilterRunnerForTests } from '../../filters/webgl2-filter-runner.ts';
import { FINGERPRINT, RECEIPT, profileFor } from '../../filters/__tests__/filter-budget-fixtures.ts';

/**
 * PEWORK-1528: the Filter dialog measures the staged frame with `describeProcessorStaging` instead of staging the layer.
 * The same scenarios run twice through the real store and the real hook: once with the measure answered by the real
 * `stageProcessorInput` (what the measure was before), once by `describeProcessorStaging`. Every decision the dialog takes
 * (the preview, what OK runs, the selection handed to the run, the gate's purposes, the history and the close) must be
 * equal, and only the allocations may differ: the describing measure makes no surface at all.
 */

const gate = vi.hoisted(() => ({ spy: null as MockInstance | null }));
vi.mock('../../filters/filter-admission.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/filter-admission.ts')>();
  const spy = vi.fn(actual.gateFilterDialogRun);
  gate.spy = spy as unknown as MockInstance;
  return { ...actual, gateFilterDialogRun: spy };
});

const ab = vi.hoisted(() => ({ mode: 'describe' as 'describe' | 'stage', measured: 0, canvases: 0, inMeasure: 0 }));
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>();
  return {
    ...actual,
    describeProcessorStaging: (...args: Parameters<typeof actual.describeProcessorStaging>) => {
      ab.measured += 1;
      const before = ab.canvases;
      try {
        return ab.mode === 'stage'
          ? actual.stageProcessorInput(...(args as Parameters<typeof actual.stageProcessorInput>))
          : actual.describeProcessorStaging(...args);
      } finally {
        ab.inMeasure += ab.canvases - before;
      }
    },
  };
});

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: 64, height: 48 };
const N = SIZE.width * SIZE.height;

let frames: (() => void)[] = [];
const scheduler: PreviewScheduler = (run) => {
  frames.push(run);
  return () => {
    frames = frames.filter((pending) => pending !== run);
  };
};

const onClose = vi.fn();
const readRaster = vi.fn((_layer: unknown): FilterRaster => ({ ...SIZE, data: new Uint8ClampedArray(N * 4) }));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  dialog: ReturnType<typeof useFilterDialog> | null;
};
type Harness = { current: Probe };

let gpuMaxSide: () => number | null = () => 16384;
let dialogType: RegisteredFilterType = 'adjustment.invert';

function Dialog({ probeRef }: { probeRef: { current: Probe } }) {
  const dialog = useFilterDialog({
    type: dialogType,
    onClose,
    schedulePreview: scheduler,
    gpuAvailable: () => true,
    gpuMaxSide: () => gpuMaxSide(),
    readRaster: readRaster as never,
    slicedRun: { yieldToEventLoop: () => Promise.resolve(), now: () => 0, sliceBudgetMs: 1000 },
  });
  useLayoutEffect(() => {
    probeRef.current.dialog = dialog;
  });
  useLayoutEffect(
    () => () => {
      probeRef.current.dialog = null;
    },
    [probeRef]
  );
  return null;
}

function Shell({ open, probeRef }: { open: boolean; probeRef: { current: Probe } }) {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useLayoutEffect(() => {
    probeRef.current.store = store;
    probeRef.current.dispatch = dispatch;
    probeRef.current.layers = layers;
    probeRef.current.history = history;
  });
  return open ? <Dialog probeRef={probeRef} /> : null;
}

const runs: ToolArgs[] = [];
/** When set, the stub processor fails the way the GPU-only processor does with no GPU (a typed refusal). */
let failOnGpu = false;
let processorSpy: MockInstance;

beforeEach(() => {
  resetWebGL2FilterRunnerForTests();
  setFilterBudgetProfile(null);
  gpuMaxSide = () => 16384;
  dialogType = 'adjustment.invert';
  failOnGpu = false;
  runs.length = 0;
  frames = [];
  onClose.mockClear();
  readRaster.mockClear();
  gate.spy!.mockClear();
  forgetFilterDialogParamsForTests();
  processorSpy = vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation(() => (args) => {
    // jsdom has no WebGL2: this throws the typed `no-webgl2` refusal, as the real processor's precheck does.
    if (failOnGpu) requireGpuForRaster(SIZE.width, SIZE.height);
    runs.push(args);
    return [new OffscreenCanvas(SIZE.width, SIZE.height)];
  });
});

afterEach(() => {
  processorSpy.mockRestore();
  setFilterBudgetProfile(null);
});

const dialog = (result: Harness) => {
  const current = result.current.dialog;
  if (!current) throw new Error('the dialog is not open');
  return current;
};
const slot = (result: Harness, id: string) => result.current.store.previewLayers.current[id];
const actions = (result: Harness) => result.current.store.history.map((entry) => [entry.actionName, entry.layerId]);

function flushFrame() {
  const pending = frames;
  frames = [];
  act(() => {
    for (const run of pending) run();
  });
}

async function ok(result: Harness): Promise<RasterCommandResult> {
  const { ok: submit } = dialog(result);
  let returned!: RasterCommandResult;
  await act(async () => {
    returned = await submit();
  });
  return returned;
}

/** Installs a profile qualified from the fixtures, with `limits` overriding theirs, through the one injection point. */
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

type GateCall = Record<string, unknown>;
const gateCalls = (): GateCall[] => gate.spy!.mock.calls.map((call) => call[0] as GateCall);

const SELECTION = {
  id: 'sel',
  isActive: true,
  pos: { x: 0, y: 0, width: 10, height: 10 },
  points: [
    [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ],
  ],
};
const select = (result: Harness) =>
  act(() => {
    result.current.dispatch({ type: 'SET_SELECTIONS', payload: [SELECTION as never] });
  });
const op = (transform: object, enabled = true) => ({ id: 'o', kind: 'affine-transform', enabled, transform });
/**
 * What each layer must give the run, worked out from the layer and not from the hook: the frame origin the selection is
 * expressed in (where the layer's staged raster sits in the document), or the refusal when a selection is active.
 */
type Expected = { origin: readonly [number, number] } | { refused: string };
const LAYER_PATCHES: Array<[string, Record<string, unknown>, Expected]> = [
  ['plain', {}, { origin: [0, 0] }],
  ['quarter turn', { operations: [op({ a: 0, b: 1, c: -1, d: 0, e: 48, f: 0 })] }, { origin: [0, 0] }],
  ['scaled 2x', { operations: [op({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 })] }, { origin: [0, 0] }],
  ['moved by a retained translate', { operations: [op({ a: 1, b: 0, c: 0, d: 1, e: 5, f: 7 })] }, { origin: [5, 7] }],
  [
    'moved up and left by a retained translate',
    { operations: [op({ a: 1, b: 0, c: 0, d: 1, e: -6, f: -2 })] },
    { origin: [-6, -2] },
  ],
  ['disabled op', { operations: [op({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }, false)] }, { origin: [0, 0] }],
  ['singular op', { operations: [op({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 })] }, { refused: 'stage-failed' }],
  [
    'over the selection cap',
    { pos: { x: 0, y: 0, width: 4097, height: 4096 } },
    { refused: 'selection-over-pixel-limit' },
  ],
];

function openWith(patch: Record<string, unknown>) {
  const probeRef = { current: { dialog: null } as unknown as Probe };
  const view = render(
    <StoreProvider>
      <Shell open={false} probeRef={probeRef} />
    </StoreProvider>
  );
  const result: Harness = probeRef;
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  const background = Object.values(result.current.store.layers)[0]!.id;
  act(() => {
    result.current.layers.createBlankLayer(
      { color: '#000000', opacity: 1, pos: { x: 0, y: 0, ...SIZE } },
      false,
      background
    );
  });
  const a = Object.keys(result.current.store.layers).find((id) => id !== background)!;
  act(() => {
    result.current.layers.setActiveLayer(a);
  });
  if (Object.keys(patch).length > 0) {
    act(() => {
      const layers = result.current.store.getCurrentState().layers;
      result.current.dispatch({
        type: 'SET_LAYERS',
        payload: { ...layers, [a]: { ...layers[a]!, ...patch } as never },
      });
    });
  }
  act(() =>
    view.rerender(
      <StoreProvider>
        <Shell open probeRef={probeRef} />
      </StoreProvider>
    )
  );
  return { result, a, view };
}

const watch = () => {
  const Real = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Real {
      constructor(width: number, height: number) {
        super(width, height);
        ab.canvases += 1;
      }
    }
  );
};

async function dialogScenario(
  mode: 'describe' | 'stage',
  patch: Record<string, unknown>,
  selected: boolean,
  gateMode: 'none' | 'refuse'
) {
  ab.mode = mode;
  ab.measured = 0;
  ab.canvases = 0;
  ab.inMeasure = 0;
  runs.length = 0;
  frames = [];
  setFilterBudgetProfile(null);
  gate.spy!.mockClear();
  onClose.mockClear();
  forgetFilterDialogParamsForTests();
  dialogType = 'blur.gaussian';
  if (gateMode === 'refuse') install({ maxCpuBytesPerRun: 1 });
  watch();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { result, a, view } = openWith(patch);
  if (selected) select(result);
  flushFrame();
  const record: Record<string, unknown> = {
    previewStatus: dialog(result).status ?? null,
    previewRan: slot(result, a) !== undefined,
    previewArgs: runs.map((r) => (r as unknown as { selection?: unknown }).selection ?? null),
  };
  const history = actions(result);
  const answer = await ok(result);
  record.ok = answer;
  record.historyGrew = actions(result).length - history.length;
  record.allArgs = runs.map((r) => JSON.stringify((r as unknown as { selection?: unknown }).selection ?? null));
  record.gate = gateCalls().map((c) => c.purpose);
  record.closed = onClose.mock.calls.length;
  record.logged = logged.mock.calls.length;
  const out = { record, inMeasure: ab.inMeasure, measured: ab.measured };
  logged.mockRestore();
  view.unmount();
  vi.unstubAllGlobals();
  return out;
}

describe('Filter dialog: describing the frame takes the same decisions as staging it', () => {
  const rows: Array<[string, Record<string, unknown>, boolean, 'none' | 'refuse', Expected]> = [];
  for (const [label, patch, expected] of LAYER_PATCHES)
    for (const selected of [true, false])
      for (const gateMode of ['none', 'refuse'] as const)
        rows.push([`${label} | selection ${selected} | gate ${gateMode}`, patch, selected, gateMode, expected]);
  let stagedSurfaces = 0;
  let measured = 0;
  it.each(rows)('%s', async (_label, patch, selected, gateMode, expected) => {
    const a = await dialogScenario('stage', patch, selected, gateMode);
    const b = await dialogScenario('describe', patch, selected, gateMode);
    expect(b.record).toEqual(a.record);
    if (selected && gateMode === 'none') {
      // The decision itself, from the layer: the run gets the selection expressed in the staged raster's frame, or the
      // command is refused with the reason the layer's size gives.
      if ('refused' in expected) {
        expect(b.record.ok).toMatchObject({ ok: false, refusal: { code: expected.refused } });
        expect(b.record.previewArgs).toEqual([]);
      } else {
        const [ox, oy] = expected.origin;
        const points = [
          [
            { x: 0 - ox, y: 0 - oy },
            { x: 10 - ox, y: 0 - oy },
            { x: 10 - ox, y: 10 - oy },
          ],
        ];
        expect(b.record.ok).toEqual({ ok: true });
        expect((b.record.previewArgs as Array<{ points: unknown }>).map((handed) => handed.points)).toEqual([points]);
        expect(JSON.parse((b.record.allArgs as string[]).at(-1)!).points).toEqual(points);
      }
    }
    expect(b.measured).toBe(a.measured);
    expect(b.inMeasure, 'describe made no canvas').toBe(0);
    stagedSurfaces += a.inMeasure;
    measured += b.measured;
  });
  it('the comparison is not vacuous: the staging measure made surfaces and the describing measure was asked', () => {
    expect(rows.length).toBeGreaterThan(0);
    expect(stagedSurfaces, 'some layer needed a surface under the staging measure').toBeGreaterThan(0);
    expect(measured, 'the describing measure was called').toBeGreaterThan(0);
  });
});
