// PEWORK-1528: the real Filter Gallery hook, with the frame measured by the real `describeProcessorStaging` ('describe') or
// by the real `stageProcessorInput` ('stage', what the measure was before). The same scenarios run in both modes; every
// decision the hook takes (the status, the args handed to the run, what Apply publishes or recomputes) must be equal, and
// only the allocations differ: the describing measure makes no surface at all.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useFilterGallery } from '../useFilterGallery.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import { setFilterBudgetProfile } from '../../filters/filter-admission.ts';
import { filterBudgetDigest } from '../../filters/filter-budget-profile.ts';
import { installFilterBudgetProfile } from '../../filters/filter-budget-startup.ts';
import { FINGERPRINT, RECEIPT, profileFor } from '../../filters/__tests__/filter-budget-fixtures.ts';

const updateLayerByTool = vi.hoisted(() => vi.fn(async (_args: unknown): Promise<boolean> => true));
const tempUpdateLayer = vi.hoisted(() => vi.fn((_args: unknown): boolean => true));
const cancelLayerPreview = vi.hoisted(() => vi.fn());
const ab = vi.hoisted(() => ({ mode: 'describe' as 'describe' | 'stage', measured: 0, canvases: 0 }));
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
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>();
  return {
    ...actual,
    describeProcessorStaging: (...args: Parameters<typeof actual.describeProcessorStaging>) => {
      ab.measured += 1;
      return ab.mode === 'stage'
        ? actual.stageProcessorInput(...(args as Parameters<typeof actual.stageProcessorInput>))
        : actual.describeProcessorStaging(...args);
    },
  };
});

class CountingCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    ab.canvases += 1;
  }
  getContext() {
    return new Proxy({}, { get: (_t, key) => (key === 'canvas' ? this : () => {}), set: () => true });
  }
}

const SIDE = 10;
const base = (id: string, over: Record<string, unknown> = {}) => ({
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
  pos: { x: 3, y: 4, width: SIDE, height: SIDE },
  presentationBounds: null,
  operations: [],
  ...over,
});
const op = (transform: object, enabled = true) => ({ id: 'o', kind: 'affine-transform', enabled, transform });
/**
 * What each layer must give the run, worked out from the layer and not from the hook: the frame origin the selection is
 * expressed in (the layer's frame in the document, where its staged raster sits), or the refusal.
 */
type Expected = { origin: readonly [number, number] } | { refused: string };
const LAYERS: Array<[string, Record<string, unknown>, Expected]> = [
  ['plain', {}, { origin: [3, 4] }],
  ['quarter turn', { operations: [op({ a: 0, b: 1, c: -1, d: 0, e: 10, f: 0 })] }, { origin: [3, 4] }],
  ['scaled 2x', { operations: [op({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 })] }, { origin: [3, 4] }],
  ['moved by a retained translate', { operations: [op({ a: 1, b: 0, c: 0, d: 1, e: 5, f: 7 })] }, { origin: [8, 11] }],
  [
    'moved up and left by a retained translate',
    { operations: [op({ a: 1, b: 0, c: 0, d: 1, e: -6, f: -2 })] },
    { origin: [-3, 2] },
  ],
  ['disabled op', { operations: [op({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }, false)] }, { origin: [3, 4] }],
  ['high density', { bitmap: { width: 2 * SIDE, height: 2 * SIDE } }, { origin: [3, 4] }],
  [
    'baked',
    {
      presentationBounds: { x: -2, y: 1, width: 12, height: 14 },
      bitmap: { width: 12, height: 14 },
      operations: [op({ a: 1, b: 0, c: 0, d: 1, e: 1, f: 1 })],
    },
    { origin: [-2, 1] },
  ],
  ['singular op (refused)', { operations: [op({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 })] }, { refused: 'stage-failed' }],
  [
    'over the selection cap',
    { pos: { x: 0, y: 0, width: 4097, height: 4096 }, bitmap: { width: 4097, height: 4096 } },
    { refused: 'selection-over-pixel-limit' },
  ],
  [
    'at the selection cap',
    { pos: { x: 0, y: 0, width: 4096, height: 4096 }, bitmap: { width: 4096, height: 4096 } },
    { origin: [0, 0] },
  ],
  [
    'scaled to over the cap',
    {
      pos: { x: 0, y: 0, width: 4096, height: 2049 },
      bitmap: { width: 4096, height: 2049 },
      operations: [op({ a: 1, b: 0, c: 0, d: 2, e: 0, f: 0 })],
    },
    { refused: 'selection-over-pixel-limit' },
  ],
];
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
const stack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };

function install(limits: Record<string, number>) {
  const baseProfile = profileFor([RECEIPT]);
  const profile = { ...baseProfile, limits: { ...baseProfile.limits, ...limits } };
  const installed = installFilterBudgetProfile({
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts: [RECEIPT],
    observedFingerprint: FINGERPRINT,
  });
  if (!installed.installed) throw new Error(`${installed.kind}: ${installed.detail}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  clearCommandStatus();
  reuse.record = null;
  setFilterBudgetProfile(null);
  updateLayerByTool.mockResolvedValue(true);
  tempUpdateLayer.mockReturnValue(true);
  storeState.previewLayers.current = {};
  ab.measured = 0;
  ab.canvases = 0;
  vi.stubGlobal('OffscreenCanvas', CountingCanvas);
});
afterEach(() => {
  clearCommandStatus();
  setFilterBudgetProfile(null);
  vi.unstubAllGlobals();
});

async function scenario(
  mode: 'describe' | 'stage',
  layer: Record<string, unknown>,
  selected: boolean,
  gate: 'none' | 'refuse',
  apply: 'recompute' | 'publish-preview'
): Promise<{ record: Record<string, unknown>; canvases: number; measured: number }> {
  ab.mode = mode;
  ab.canvases = 0;
  ab.measured = 0;
  vi.clearAllMocks();
  clearCommandStatus();
  setFilterBudgetProfile(null);
  if (gate === 'refuse') install({ maxCpuBytesPerRun: 1 });
  reuse.record = null;
  storeState.layers = { a: base('a', layer) };
  storeState.activeLayerId = 'a';
  storeState.selections = selected ? [SELECTION] : [];
  storeState.activeSelectionId = selected ? 'sel' : null;
  storeState.previewLayers.current = {};
  const { result, unmount } = renderHook(() =>
    useFilterGallery({
      gpuAvailable: () => true,
      gpuMaxSide: () => 16384,
      gpuState: () => ({ state: 'available', reason: null, creations: [], failedCreations: 0 }) as never,
    })
  );
  let previewed: unknown;
  act(() => {
    previewed = result.current.previewStack(stack);
  });
  if (apply === 'publish-preview')
    reuse.record = {
      toolArgs: tempUpdateLayer.mock.calls[0]
        ? (tempUpdateLayer.mock.calls[0][0] as { toolArgs: unknown }).toolArgs
        : { toolName: 'filter', stack },
    };
  let applied: unknown;
  await act(async () => {
    applied = await result.current.applyStack(stack);
  });
  const record: Record<string, unknown> = {
    previewed,
    previewArgs: tempUpdateLayer.mock.calls.map((c) => (c[0] as { toolArgs: unknown }).toolArgs),
    applied,
    applyArgs: updateLayerByTool.mock.calls.map((c) => (c[0] as { toolArgs: unknown }).toolArgs),
    expectedPreviewRecord: updateLayerByTool.mock.calls.map((c) =>
      Boolean((c[0] as { expectedPreview?: unknown }).expectedPreview)
    ),
    status: result.current.status,
  };
  const out = { record, canvases: ab.canvases, measured: ab.measured };
  unmount();
  return out;
}

describe('Filter Gallery: describing the frame takes the same decisions as staging it', () => {
  const rows: Array<
    [string, Record<string, unknown>, boolean, 'none' | 'refuse', 'recompute' | 'publish-preview', Expected]
  > = [];
  for (const [label, layer, expected] of LAYERS)
    for (const selected of [true, false])
      for (const gate of ['none', 'refuse'] as const)
        for (const apply of ['recompute', 'publish-preview'] as const)
          rows.push([
            `${label} | selection ${selected} | gate ${gate} | apply ${apply}`,
            layer,
            selected,
            gate,
            apply,
            expected,
          ]);

  let withSurface = 0;
  let described = 0;
  it.each(rows)('%s', async (_label, layer, selected, gate, apply, expected) => {
    const a = await scenario('stage', layer, selected, gate, apply);
    const b = await scenario('describe', layer, selected, gate, apply);
    expect(b.record).toEqual(a.record);
    if (gate === 'none' && (b.record.previewed as { ok: boolean }).ok) {
      // An Apply that publishes its preview's record hands that record on and runs nothing again; one that recomputes
      // runs the processor itself. Either way the args it publishes are the preview's.
      expect(b.record.expectedPreviewRecord).toEqual([apply === 'publish-preview']);
      expect(b.record.applyArgs).toEqual(b.record.previewArgs);
    }
    if (selected && gate === 'none' && apply === 'recompute') {
      // The decision itself, from the layer: the run gets the selection expressed in the staged raster's frame, or the
      // command is refused with the reason the layer's size gives.
      if ('refused' in expected) {
        expect(b.record.previewed).toMatchObject({ ok: false, refusal: { code: expected.refused } });
        expect(b.record.applied).toMatchObject({ ok: false, refusal: { code: expected.refused } });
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
        const handed = (record: unknown) => (record as { selection: { points: unknown } }).selection.points;
        expect((b.record.previewArgs as unknown[]).map(handed)).toEqual([points]);
        expect((b.record.applyArgs as unknown[]).map(handed)).toEqual([points]);
      }
    }
    expect(b.measured).toBe(a.measured);
    expect(b.canvases, 'describe never stages the layer').toBe(0);
    if (a.canvases > 0) withSurface += 1;
    described += b.measured;
  });
  it('the comparison is not vacuous: the staging measure made surfaces and the describing measure was asked', () => {
    expect(rows.length).toBeGreaterThan(0);
    expect(withSurface, 'some layer needed a surface under the staging measure').toBeGreaterThan(0);
    expect(described, 'the describing measure was called').toBeGreaterThan(0);
  });
});
