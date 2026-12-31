// PEWORK-1490: seeded layered imports whose rasters are made by settled conversions (some refused), then asked about again
// (an approval that is stale, answers yes, no, rejects, throws, or is overtaken by a newer open or an unmount while it is
// asked), then published or refused by the store, with a surfaces cancel and raster closes that throw. Each scenario is
// checked against a model of the contract written from the card, not from the code: a refused or declined import gives back
// every raster it made once and none of the file's own, a published one gives back nothing, and an import that fails
// rejects with the error that failed it, never with a cleanup error.
// PSD_RENEWAL_SEEDS raises the number of scenarios (default 120) and PSD_RENEWAL_FIRST moves the first seed.
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import type { ReplacementApproval } from '../../contexts/UnsavedChangesContext.tsx';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { overtakeDocumentImports, useApp } from '../useApp.ts';

const harness = vi.hoisted(() => ({
  state: { documentId: 'previous-document' },
  mounted: true,
  dispatch: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      ...harness.state,
      canvasRef: { current: null },
      toolOverlayRef: { current: null },
      rectOverlayRef: { current: null },
      currentArgs: { current: {} },
      toolName: 'reposition',
      activeSelectionId: null,
      selections: [],
      selectionCleared: null,
      clearPreviewLayers: vi.fn(),
      getCurrentState: () => harness.state,
      adoptLayerBitmaps: vi.fn(),
      isStoreMounted: () => harness.mounted,
      isWorkspaceShell: () => false,
    },
    harness.dispatch,
  ],
}));

vi.mock('../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ createBlankLayer: vi.fn(), createLayerFromBitmap: vi.fn(), commitDirtyTool: vi.fn() }),
}));

vi.mock('../../util/document-surfaces.ts', () => ({
  prepareDocumentSurfaces: () => ({ cancel: harness.cancel }),
}));

const SEEDS = Number(process.env.PSD_RENEWAL_SEEDS ?? 120);
const FIRST = Number(process.env.PSD_RENEWAL_FIRST ?? 1);
const size = { width: 20, height: 10 };

beforeEach(() => {
  harness.state.documentId = 'previous-document';
  harness.mounted = true;
  harness.cancel.mockReset();
  harness.dispatch.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Whatever a promise or a callback can fail with: not only Error objects. */
function failureOf(seed: number, message: string): unknown {
  const kind = seed % 4;
  if (kind === 0) return message;
  if (kind === 1) return { code: message };
  return new Error(message);
}

type Raster = { width: number; height: number; close: ReturnType<typeof vi.fn>; closeFails?: boolean };

function seeded(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (low: number, high: number) => low + Math.floor(next() * (high - low + 1)),
    pick: <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    chance: (probability: number) => next() < probability,
  };
}

type Source = { kind: 'mutable'; refused: boolean; delay: number; closeFails: boolean } | { kind: 'borrowed' };
type Check = 'stale' | 'current' | 'throws';
type Answer = 'yes' | 'no' | 'rejects' | 'throws';
type Dispatch = 'publishes' | 'refuses' | 'publishes then throws';
type Scenario = {
  sources: Source[];
  approval: { checks: Check[]; answers: Answer[]; during: 'nothing' | 'newer open' | 'unmount' } | null;
  dispatch: Dispatch;
  cancelFails: boolean;
};

function scenarioFor(seed: number): Scenario {
  const random = seeded(seed * 7919 + 13);
  const sources: Source[] = [];
  for (let count = random.int(1, 5); count > 0; count--) {
    sources.push(
      random.chance(0.25)
        ? { kind: 'borrowed' }
        : { kind: 'mutable', refused: random.chance(0.15), delay: random.int(0, 3), closeFails: random.chance(0.25) }
    );
  }
  const approval = random.chance(0.8)
    ? {
        checks: Array.from({ length: random.int(1, 3) }, () =>
          random.pick(['stale', 'stale', 'current', 'throws'] as const)
        ),
        answers: Array.from({ length: random.int(1, 3) }, () =>
          random.pick(['yes', 'yes', 'no', 'rejects', 'throws'] as const)
        ),
        during: random.pick(['nothing', 'nothing', 'nothing', 'newer open', 'unmount'] as const),
      }
    : null;
  return {
    sources,
    approval,
    dispatch: random.pick(['publishes', 'publishes', 'refuses', 'publishes then throws'] as const),
    cancelFails: random.chance(0.4),
  };
}

const imageLayer = (id: string, order: number, source: unknown): Layer => {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap: source as ImageBitmap, pos, isBedrock: false },
  } as Layer;
};

type Expected =
  | { outcome: 'resolves'; value: boolean; published: boolean; dispatched: boolean; cancelled: boolean }
  | {
      outcome: 'rejects';
      because: 'a raster' | 'the approval check' | 'the approval answer' | 'the store';
      dispatched: boolean;
      cancelled: boolean;
    };

/** The contract, stepped through by hand: who answers first decides, and only a published import keeps its rasters. */
function modelOf(scenario: Scenario): Expected {
  if (scenario.sources.some((source) => source.kind === 'mutable' && source.refused)) {
    return { outcome: 'rejects', because: 'a raster', dispatched: false, cancelled: false };
  }
  const { approval } = scenario;
  if (approval) {
    let overtaken = false;
    let asked = 0;
    let answered = 0;
    for (;;) {
      if (overtaken)
        return { outcome: 'resolves', value: false, published: false, dispatched: false, cancelled: false };
      const check = approval.checks[asked++] ?? 'current';
      if (check === 'throws')
        return { outcome: 'rejects', because: 'the approval check', dispatched: false, cancelled: false };
      if (check === 'current') break;
      const answer = approval.answers[answered++] ?? 'yes';
      if (approval.during !== 'nothing') overtaken = true;
      if (answer === 'rejects' || answer === 'throws') {
        return { outcome: 'rejects', because: 'the approval answer', dispatched: false, cancelled: false };
      }
      if (answer === 'no')
        return { outcome: 'resolves', value: false, published: false, dispatched: false, cancelled: false };
    }
  }
  if (scenario.dispatch === 'refuses') {
    return { outcome: 'rejects', because: 'the store', dispatched: true, cancelled: true };
  }
  return { outcome: 'resolves', value: true, published: true, dispatched: true, cancelled: false };
}

async function perform(scenario: Scenario, seed: number, stickyCloses = new Set<number>()) {
  const refusals = new Map<number, unknown>();
  const owned: Raster[] = [];
  const borrowed: Raster[] = [];
  const plans = new Map<unknown, () => Promise<Raster>>();
  const layers: Record<string, Layer> = {};
  scenario.sources.forEach((source, index) => {
    const id = `layer-${index}`;
    if (source.kind === 'borrowed') {
      const raster: Raster = { ...size, close: vi.fn() };
      borrowed.push(raster);
      layers[id] = imageLayer(id, index, raster);
      return;
    }
    const canvas = { ...size } as unknown as HTMLCanvasElement;
    const raster: Raster = {
      ...size,
      closeFails: source.closeFails,
      // It refuses once and closes at the retry that precedes the next import's admission (PEWORK-1672).
      close: vi.fn(() => {
        if (source.closeFails && (raster.close.mock.calls.length === 1 || stickyCloses.has(index)))
          throw new Error(`close refused ${index}`);
      }),
    };
    layers[id] = imageLayer(id, index, canvas);
    plans.set(canvas, async () => {
      for (let tick = 0; tick < source.delay; tick++) await Promise.resolve();
      if (source.refused) {
        const error = failureOf(seed + index, `raster refused ${index}`);
        refusals.set(index, error);
        throw error;
      }
      owned.push(raster);
      return raster;
    });
  });
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn((source: unknown) => plans.get(source)!())
  );

  const failures = {
    check: failureOf(seed, `approval check failed ${seed}`),
    answer: failureOf(seed + 1, `approval answer failed ${seed}`),
    store: failureOf(seed + 2, `store refused ${seed}`),
    cancel: failureOf(seed + 3, `cancel refused ${seed}`),
  };
  const cancelled: string[] = [];
  harness.cancel.mockImplementation(() => {
    cancelled.push('cancel');
    if (scenario.cancelFails) throw failures.cancel;
  });
  harness.dispatch.mockImplementation((action: { payload: { documentId: string } }) => {
    if (scenario.dispatch === 'refuses') throw failures.store;
    harness.state.documentId = action.payload.documentId;
    if (scenario.dispatch === 'publishes then throws') throw failures.store;
  });

  let approval: ReplacementApproval | undefined;
  if (scenario.approval) {
    const { checks, answers, during } = scenario.approval;
    let asked = 0;
    let answered = 0;
    approval = {
      isCurrent: () => {
        const check = checks[asked++] ?? 'current';
        if (check === 'throws') throw failures.check;
        return check === 'current';
      },
      renew: async () => {
        const answer = answers[answered++] ?? 'yes';
        if (during === 'newer open') overtakeDocumentImports();
        if (during === 'unmount') harness.mounted = false;
        await Promise.resolve();
        if (answer === 'throws') throw failures.answer;
        if (answer === 'rejects') return Promise.reject(failures.answer);
        return answer === 'yes';
      },
    };
  }

  const document: PsdDocument = { size, warnings: [], layers };
  const { result, unmount } = renderHook(() => useApp());
  const settled = await result.current
    .setImageFromUpload({ fileName: `seed-${seed}.psd`, document }, approval ? { approval } : {})
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
  unmount();
  return { settled, owned, borrowed, failures, cancelled, refusals };
}

async function withSeedCleanup(seed: number, run: () => Promise<void>) {
  let failed = false;
  let originalError: unknown;
  try {
    await run();
  } catch (error) {
    failed = true;
    originalError = error;
  }
  let cleanupFailed = false;
  let cleanupError: unknown;
  try {
    expect(pageView().retryUnsettledMemory(), `seed ${seed} cleanup`).toBe(false);
  } catch (error) {
    cleanupFailed = true;
    cleanupError = error;
  } finally {
    vi.unstubAllGlobals();
    vi.mocked(console.error).mockClear();
    harness.state.documentId = 'previous-document';
    harness.mounted = true;
    harness.cancel.mockReset();
    harness.dispatch.mockReset();
  }
  if (failed && cleanupFailed)
    throw new AggregateError([originalError, cleanupError], `seed ${seed} and cleanup both failed`, {
      cause: originalError,
    });
  if (failed) throw originalError;
  if (cleanupFailed) throw cleanupError;
}

describe('a layered import whose rasters are made, then asked about again, then published or refused', () => {
  it('retains the original failure when cleanup also fails', async () => {
    const original = new Error('original assertion');
    const retry = vi.spyOn(pageView(), 'retryUnsettledMemory').mockReturnValueOnce(true);
    harness.mounted = false;
    harness.cancel();
    try {
      let received: unknown;
      try {
        await withSeedCleanup(904, async () => {
          throw original;
        });
      } catch (error) {
        received = error;
      }
      expect(received).toBeInstanceOf(AggregateError);
      expect((received as AggregateError).errors[0]).toBe(original);
      expect((received as AggregateError).errors[1]).toBeInstanceOf(Error);
      expect((received as AggregateError).cause).toBe(original);
      expect(harness.mounted).toBe(true);
      expect(harness.cancel).not.toHaveBeenCalled();
    } finally {
      retry.mockRestore();
    }
  });

  it('reports a cleanup failure when the seed itself succeeds', async () => {
    const retry = vi.spyOn(pageView(), 'retryUnsettledMemory').mockReturnValueOnce(true);
    try {
      await expect(withSeedCleanup(905, async () => {})).rejects.toThrow('seed 905 cleanup');
    } finally {
      retry.mockRestore();
    }
  });

  it('settles an interrupted seed before the next seed runs', async () => {
    const scenario: Scenario = {
      sources: [{ kind: 'mutable', refused: false, delay: 0, closeFails: true }],
      approval: { checks: ['throws'], answers: [], during: 'nothing' },
      dispatch: 'publishes',
      cancelFails: false,
    };
    const interrupted = new Error('injected assertion failure');
    let first: Raster | undefined;
    await expect(
      withSeedCleanup(902, async () => {
        const result = await perform(scenario, 902);
        first = result.owned[0];
        expect(pageView().hasUnsettledMemory()).toBe(true);
        throw interrupted;
      })
    ).rejects.toBe(interrupted);
    expect(first?.close).toHaveBeenCalledTimes(2);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    await withSeedCleanup(903, async () => {
      const result = await perform(scenario, 903);
      expect(result.settled).toEqual({ error: result.failures.check });
      expect(result.owned[0]!.close).toHaveBeenCalledTimes(1);
      expect(pageView().hasUnsettledMemory()).toBe(true);
    });
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('retains a persistent failure while settling its sibling and preserving the primary error', async () => {
    const sticky = new Set([1]);
    const scenario: Scenario = {
      sources: [
        { kind: 'mutable', refused: false, delay: 0, closeFails: true },
        { kind: 'mutable', refused: false, delay: 0, closeFails: true },
      ],
      approval: { checks: ['throws'], answers: [], during: 'nothing' },
      dispatch: 'publishes',
      cancelFails: false,
    };
    try {
      const { settled, owned, failures } = await perform(scenario, 901, sticky);
      expect(settled).toEqual({ error: failures.check });
      expect(owned.map((raster) => raster.close.mock.calls.length)).toEqual([1, 1]);
      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().observe().questions).toBe(2);
      expect(pageView().retryUnsettledMemory()).toBe(true);
      expect(owned.map((raster) => raster.close.mock.calls.length)).toEqual([2, 2]);
      expect(pageView().observe().questions).toBe(1);
      expect(
        vi
          .mocked(console.error)
          .mock.calls.filter(([message]) => String(message).includes('retirement remains unsettled'))
      ).toHaveLength(1);
      sticky.clear();
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(owned.map((raster) => raster.close.mock.calls.length)).toEqual([2, 3]);
      expect(pageView().observe().questions).toBe(0);
      expect(settled).toEqual({ error: failures.check });
    } finally {
      sticky.clear();
      expect(pageView().retryUnsettledMemory()).toBe(false);
    }
  });

  it(`closes what it made once and keeps its own error, in ${SEEDS} seeded scenarios`, async () => {
    const wrong: string[] = [];
    const seen = {
      rasterRefused: 0,
      declined: 0,
      overtaken: 0,
      approvalFailed: 0,
      storeRefused: 0,
      published: 0,
      publishedThenThrew: 0,
      cancelThrew: 0,
      closeThrew: 0,
    };
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      await withSeedCleanup(seed, async () => {
        const scenario = scenarioFor(seed);
        const expected = modelOf(scenario);
        const { settled, owned, borrowed, failures, cancelled, refusals } = await perform(scenario, seed);
        const problems: string[] = [];

        if (expected.outcome === 'rejects') {
          if (!('error' in settled)) problems.push(`resolved ${JSON.stringify(settled)} but should reject`);
          else {
            const first = [...refusals.entries()].sort(([a], [b]) => a - b)[0]?.[1];
            const want = {
              'a raster': first,
              'the approval check': failures.check,
              'the approval answer': failures.answer,
              'the store': failures.store,
            }[expected.because];
            if (settled.error !== want)
              problems.push(`rejected with ${String(settled.error)}, not the error of ${expected.because}`);
          }
        } else if (!('value' in settled) || settled.value !== expected.value) {
          problems.push(`answered ${JSON.stringify(settled)} but should answer ${expected.value}`);
        }

        const published = expected.outcome === 'resolves' && expected.published;
        const kept = owned.filter((raster) => raster.close.mock.calls.length !== (published ? 0 : 1));
        if (kept.length)
          problems.push(
            `${kept.length} of ${owned.length} made rasters were not ${published ? 'kept open' : 'closed once'}`
          );
        if (borrowed.some((raster) => raster.close.mock.calls.length)) problems.push('a borrowed raster was closed');
        if (harness.dispatch.mock.calls.length !== (expected.dispatched ? 1 : 0)) {
          problems.push(`the store was asked ${harness.dispatch.mock.calls.length} times`);
        }
        if (cancelled.length !== (expected.cancelled ? 1 : 0))
          problems.push(`the staged surfaces were cancelled ${cancelled.length} times`);
        // Initial retirement failures remain as debt until the actual page ledger retries each receipt.
        const reported = (text: string) =>
          vi.mocked(console.error).mock.calls.filter(([first]) => String(first).includes(text)).length;
        const expectedDebt = published ? 0 : owned.filter((raster) => raster.closeFails).length;
        if (pageView().hasUnsettledMemory() !== expectedDebt > 0)
          problems.push('unexpected retirement debt after import');
        if (pageView().observe().questions !== expectedDebt)
          problems.push('incorrect number of retirement obligations');
        const beforeRetry = owned.map((raster) => raster.close.mock.calls.length);
        if (pageView().retryUnsettledMemory()) problems.push('retirement debt remained after retry');
        owned.forEach((raster, index) => {
          const increment = !published && raster.closeFails ? 1 : 0;
          if (raster.close.mock.calls.length !== beforeRetry[index]! + increment)
            problems.push(`raster ${index} was retried incorrectly`);
        });
        if (borrowed.some((raster) => raster.close.mock.calls.length)) problems.push('retry closed a borrowed raster');
        const cancelReports = cancelled.length && scenario.cancelFails ? 1 : 0;
        if (reported('discard the surfaces') !== cancelReports)
          problems.push(`${reported('discard the surfaces')} reports of surfaces that would not cancel`);
        if (problems.length) wrong.push(`seed ${seed} ${JSON.stringify(scenario)}\n  ${problems.join('\n  ')}`);

        if (expected.outcome === 'rejects') {
          if (expected.because === 'a raster') seen.rasterRefused++;
          if (expected.because.startsWith('the approval')) seen.approvalFailed++;
          if (expected.because === 'the store') seen.storeRefused++;
        } else if (!expected.value) {
          if (scenario.approval?.during !== 'nothing') seen.overtaken++;
          else seen.declined++;
        } else {
          seen.published++;
          if (scenario.dispatch === 'publishes then throws') seen.publishedThenThrew++;
        }
        if (cancelled.length && scenario.cancelFails) seen.cancelThrew++;
        if (scenario.sources.some((source) => source.kind === 'mutable' && source.closeFails)) seen.closeThrew++;
      });
    }
    expect(wrong).toEqual([]);
    // The scenarios reach every branch of the model, so a quiet generator cannot hide a regression.
    if (SEEDS >= 100) {
      expect(seen.rasterRefused).toBeGreaterThanOrEqual(3);
      expect(seen.declined).toBeGreaterThanOrEqual(3);
      expect(seen.overtaken).toBeGreaterThanOrEqual(3);
      expect(seen.approvalFailed).toBeGreaterThanOrEqual(8);
      expect(seen.storeRefused).toBeGreaterThanOrEqual(5);
      expect(seen.published).toBeGreaterThanOrEqual(10);
      expect(seen.publishedThenThrew).toBeGreaterThanOrEqual(2);
      expect(seen.cancelThrew).toBeGreaterThanOrEqual(2);
      expect(seen.closeThrew).toBeGreaterThanOrEqual(10);
    }
  }, 120_000);
});
