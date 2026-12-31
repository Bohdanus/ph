import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useInvertLayer } from '../useInvertLayer.ts';
import { useApplyCurves } from '../useApplyCurves.ts';
import { useFilterGallery } from '../useFilterGallery.ts';
import { clearCommandStatus, commandStatusScope, useCommandStatus } from '../command-status-store.ts';
import type { RasterCommandRefusal, RasterCommandRefusalCode, RasterCommandResult } from '../raster-command-refusal.ts';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import Footer from '../../components/Footer/Footer.tsx';

/**
 * Every way Invert, Curves and the Filter Gallery (preview and Apply) can decline to change the
 * active layer, asserted as a reason code: none of them may return without one, and none of them
 * may write anything when it refuses. Each command's reason is also asserted where the user reads
 * it — the footer for Invert, which has no panel, and the hook's `status` for the two panels.
 */

const updateLayerByTool = vi.hoisted(() => vi.fn(async (): Promise<boolean> => true));
const tempUpdateLayer = vi.hoisted(() => vi.fn((): boolean => true));
const cancelLayerPreview = vi.hoisted(() => vi.fn());
const stageProcessorInput = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => {
  const state = {
    hasImage: true,
    totalSize: { width: 10, height: 10 },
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
  // The hook reads the live store through `getCurrentState`; here that is the same object.
  return Object.assign(state, { getCurrentState: () => state });
});

// PEWORK-1033: the Filter Gallery checks the GPU before it runs (Invert runs on the GPU only), and jsdom has
// none: the oracle stand-in runner (`oracle-webgl2-runner.ts`) is the GPU here, as in the apply-reuse test.
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  const { oracleWebGL2Runner } = await import('../../__tests__/fixtures/oracle-webgl2-runner.ts');
  return { ...actual, getWebGL2FilterRunner: () => oracleWebGL2Runner(actual) };
});

vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool, tempUpdateLayer, cancelLayerPreview }),
}));
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>()),
  stageProcessorInput,
  // Invert and Curves ask only for the staged frame; one double counts and fails both functions.
  describeProcessorStaging: stageProcessorInput,
}));

const bitmap = { width: 10, height: 10 };
const pos = { x: 0, y: 0, width: 10, height: 10 };
const layer = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: id,
  bitmap,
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
const selection = { id: 'sel-1', isActive: true, points: [[{ x: 0, y: 0 }]] };
const lift: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.7],
    [1, 1],
  ],
};
const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };

type Subject = Readonly<{
  name: string;
  /** Runs the command once and returns what it returned, plus the reason the user can now read. */
  run: () => Promise<{ result: RasterCommandResult; shown: RasterCommandRefusal | null; known: unknown }>;
  writes: () => number;
  /** The layer id the single write went to. */
  target: () => unknown;
  failedCode: RasterCommandRefusalCode;
}>;

const updateTarget = () => (updateLayerByTool.mock.calls[0] as unknown as [{ id: string }] | undefined)?.[0]?.id;
const previewTarget = () => (tempUpdateLayer.mock.calls[0] as unknown as [{ id: string }] | undefined)?.[0]?.id;

const renderAndRun = async <T,>(
  useSubject: () => T,
  call: (subject: T) => Promise<RasterCommandResult> | RasterCommandResult,
  shownOf: (subject: T, footer: ReturnType<typeof useCommandStatus>) => RasterCommandRefusal | null,
  knownOf: (subject: T) => unknown
) => {
  const { result } = renderHook(() => ({ subject: useSubject(), footer: useCommandStatus() }));
  let returned!: RasterCommandResult;
  await act(async () => {
    returned = await call(result.current.subject);
  });
  return {
    result: returned,
    shown: shownOf(result.current.subject, result.current.footer),
    known: knownOf(result.current.subject),
  };
};

const renderFilterGalleryAndApply = async () => {
  const { result } = renderHook(() => useFilterGallery());
  // Preview and Apply are separate user events. Flush the preview's draft-version render before
  // asking Apply to use the current callback; combining both calls in one act exercises a stale
  // render rather than the panel's real interaction.
  act(() => {
    result.current.previewStack(invertStack);
  });
  let returned!: RasterCommandResult;
  await act(async () => {
    returned = await result.current.applyStack(invertStack);
  });
  return {
    result: returned,
    shown: result.current.status,
    known: result.current.refusal,
  };
};

const footerReason = (footer: ReturnType<typeof useCommandStatus>) => {
  if (!footer) return null;
  // The footer shows a reason only in the scope it was reported for, which is the current one here.
  expect(footer.scope).toBe(commandStatusScope(storeState));
  return footer.refusal;
};

const SUBJECTS: readonly Subject[] = [
  {
    name: 'Invert',
    run: () =>
      renderAndRun(
        useInvertLayer,
        (hook) => hook.invertActiveLayer(),
        (_hook, footer) => footerReason(footer),
        (hook) => hook.refusal
      ),
    writes: () => updateLayerByTool.mock.calls.length,
    target: updateTarget,
    failedCode: 'commit-refused',
  },
  {
    name: 'Curves Apply',
    run: () =>
      renderAndRun(
        useApplyCurves,
        (hook) => hook.applyCurves(lift),
        (hook) => hook.status,
        (hook) => hook.refusal
      ),
    writes: () => updateLayerByTool.mock.calls.length,
    target: updateTarget,
    failedCode: 'commit-refused',
  },
  {
    name: 'Filter Gallery Apply',
    run: renderFilterGalleryAndApply,
    writes: () => updateLayerByTool.mock.calls.length,
    target: updateTarget,
    failedCode: 'commit-refused',
  },
  {
    name: 'Filter Gallery preview',
    run: () =>
      renderAndRun(
        useFilterGallery,
        (hook) => hook.previewStack(invertStack),
        (hook) => hook.status,
        (hook) => hook.refusal
      ),
    writes: () => tempUpdateLayer.mock.calls.length,
    target: previewTarget,
    failedCode: 'preview-failed',
  },
];

const PRECHECKED: readonly [RasterCommandRefusalCode, () => void][] = [
  ['no-layer', () => (storeState.activeLayerId = null)],
  ['no-pixels', () => (storeState.layers = { a: layer('a', { bitmap: null }) })],
  [
    'over-pixel-limit',
    () => (storeState.layers = { a: layer('a', { pos: { x: 0, y: 0, width: 5001, height: 5000 } }) }),
  ],
  [
    'selection-over-pixel-limit',
    () => {
      storeState.layers = { a: layer('a', { pos: { x: 0, y: 0, width: 6000, height: 4000 } }) };
      storeState.selections = [selection];
      storeState.activeSelectionId = 'sel-1';
    },
  ],
  ['locked', () => (storeState.layers = { a: layer('a', { locked: true }) })],
  ['pending-preview', () => (storeState.previewLayers.current = { a: { toolArgs: { toolName: 'levels' } } })],
];

/**
 * The background (bedrock) layer in every state the Layers panel can leave it in. Invert, Curves and
 * the Filter Gallery edit it in place (operator decision of 2026-12-11), so none of these refuses.
 */
const BEDROCK: readonly [string, () => void][] = [
  ['as the only layer', () => (storeState.layers = { a: layer('a', { isBedrock: true }) })],
  [
    'under another layer',
    () => (storeState.layers = { a: layer('a', { isBedrock: true }), b: layer('b', { order: 1 }) }),
  ],
  ['while hidden', () => (storeState.layers = { a: layer('a', { isBedrock: true, visible: false }) })],
];

beforeEach(() => {
  vi.clearAllMocks();
  clearCommandStatus();
  updateLayerByTool.mockResolvedValue(true);
  tempUpdateLayer.mockReturnValue(true);
  stageProcessorInput.mockImplementation((staged: { pos: typeof pos }) => ({ bounds: { ...staged.pos } }));
  storeState.layers = { a: layer('a') };
  storeState.activeLayerId = 'a';
  storeState.selections = [];
  storeState.activeSelectionId = null;
  storeState.previewLayers.current = {};
  storeState.historyIndex = 3;
});

afterEach(() => {
  clearCommandStatus();
});

describe.each(SUBJECTS)('$name', (subject) => {
  it('runs on an ordinary layer and shows no reason', async () => {
    const { result, shown, known } = await subject.run();
    expect(result).toEqual({ ok: true });
    expect(shown).toBeNull();
    expect(known).toBeNull();
    expect(subject.writes()).toBe(1);
  });

  it.each(BEDROCK)(
    'edits the background (bedrock) layer in place %s, with one write and no reason',
    async (_label, arrange) => {
      arrange();
      const { result, shown, known } = await subject.run();
      expect(result).toEqual({ ok: true });
      expect(shown).toBeNull();
      expect(known).toBeNull();
      expect(subject.writes()).toBe(1);
      expect(subject.target()).toBe('a');
    }
  );

  it('refuses a locked background like any locked layer', async () => {
    storeState.layers = { a: layer('a', { isBedrock: true, locked: true }) };
    const { result, shown } = await subject.run();
    expect(result.ok ? null : result.refusal.code).toBe('locked');
    expect(shown?.code).toBe('locked');
    expect(subject.writes()).toBe(0);
  });

  it.each(PRECHECKED)(
    'refuses with %s, writes nothing, and shows the reason it knew in advance',
    async (code, arrange) => {
      arrange();
      const { result, shown, known } = await subject.run();
      expect(result.ok).toBe(false);
      expect(result.ok ? null : result.refusal.code).toBe(code);
      expect(shown?.code).toBe(code);
      expect((known as RasterCommandRefusal | null)?.code).toBe(code);
      expect(subject.writes()).toBe(0);
    }
  );

  it('runs on a 24 megapixel layer taken whole, with one write and no reason', async () => {
    storeState.layers = { a: layer('a', { pos: { x: 0, y: 0, width: 6000, height: 4000 } }) };
    const { result, shown, known } = await subject.run();
    expect(result).toEqual({ ok: true });
    expect(shown).toBeNull();
    expect(known).toBeNull();
    expect(subject.writes()).toBe(1);
  });

  it('runs inside a selection on a layer at the selection limit, with one write and no reason', async () => {
    storeState.layers = { a: layer('a', { pos: { x: 0, y: 0, width: 4096, height: 4096 } }) };
    // The snapshot reads the selection's placement, which the refusal-only fixture leaves out.
    storeState.selections = [{ ...selection, pos: { x: 0, y: 0, width: 4096, height: 4096 } }];
    storeState.activeSelectionId = 'sel-1';
    const { result, shown, known } = await subject.run();
    expect(result).toEqual({ ok: true });
    expect(shown).toBeNull();
    expect(known).toBeNull();
    expect(subject.writes()).toBe(1);
  });

  it('refuses with stage-failed when the layer cannot be staged for the selection', async () => {
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
    stageProcessorInput.mockImplementation(() => {
      throw new RangeError('staging budget');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { result, shown, known } = await subject.run();
      expect(result.ok ? null : result.refusal.code).toBe('stage-failed');
      expect(shown?.code).toBe('stage-failed');
      // Not knowable in advance, so the control stays enabled and the reason follows the attempt.
      expect(known).toBeNull();
      expect(subject.writes()).toBe(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('shows a reason when the write itself is refused', async () => {
    updateLayerByTool.mockResolvedValue(false);
    tempUpdateLayer.mockReturnValue(false);
    const { result, shown, known } = await subject.run();
    expect(result.ok ? null : result.refusal.code).toBe(subject.failedCode);
    expect(shown?.code).toBe(subject.failedCode);
    expect(known).toBeNull();
    expect(subject.writes()).toBe(1);
  });
});

describe('reason lifetime', () => {
  const deferCommit = () => {
    let resolve!: (committed: boolean) => void;
    const promise = new Promise<boolean>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  };

  it('drops a panel reason once the document moves on, and on the next success', async () => {
    updateLayerByTool.mockResolvedValue(false);
    const { result, rerender } = renderHook(() => useApplyCurves());
    await act(async () => {
      await result.current.applyCurves(lift);
    });
    expect(result.current.status?.code).toBe('commit-refused');

    storeState.historyIndex = 4;
    rerender();
    expect(result.current.status).toBeNull();

    // Back at the position it was reported in (undo then redo): leaving the scope retired the reason, so it does not
    // return for a command that did not just run (PEWORK-606). A new refusal in this scope shows again.
    storeState.historyIndex = 3;
    rerender();
    expect(result.current.status).toBeNull();
    await act(async () => {
      await result.current.applyCurves(lift);
    });
    expect(result.current.status?.code).toBe('commit-refused');
    updateLayerByTool.mockResolvedValue(true);
    await act(async () => {
      await result.current.applyCurves(lift);
    });
    expect(result.current.status).toBeNull();
  });

  it('ignores a panel refusal that arrives after the scope moved on, so it cannot show on return (PEWORK-606)', async () => {
    let settle!: (committed: boolean) => void;
    updateLayerByTool.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        settle = resolve;
      })
    );
    const { result, rerender } = renderHook(() => useApplyCurves());
    const pending = result.current.applyCurves(lift);

    // The user moves on while the commit is awaited, then the commit is refused.
    storeState.historyIndex = 4;
    rerender();
    await act(async () => {
      settle(false);
      await pending;
    });
    expect(result.current.status).toBeNull();

    storeState.historyIndex = 3;
    rerender();
    expect(result.current.status).toBeNull();
  });

  it('clears the footer reason when Invert next succeeds', async () => {
    updateLayerByTool.mockResolvedValue(false);
    const { result } = renderHook(() => ({ invert: useInvertLayer(), footer: useCommandStatus() }));
    await act(async () => {
      await result.current.invert.invertActiveLayer();
    });
    expect(result.current.footer?.refusal.code).toBe('commit-refused');

    updateLayerByTool.mockResolvedValue(true);
    await act(async () => {
      await result.current.invert.invertActiveLayer();
    });
    expect(result.current.footer).toBeNull();
  });

  it.each(['Invert', 'Curves'] as const)('%s keeps a newer refusal within the same scope', async (command) => {
    const { result } = renderHook(() => ({
      invert: useInvertLayer(),
      curves: useApplyCurves(),
      footer: useCommandStatus(),
    }));
    const run = () =>
      command === 'Invert' ? result.current.invert.invertActiveLayer() : result.current.curves.applyCurves(lift);
    const readStatus = () => (command === 'Invert' ? result.current.footer?.refusal : result.current.curves.status);
    const completion = deferCommit();
    updateLayerByTool.mockReturnValueOnce(completion.promise).mockResolvedValueOnce(false);
    const first = run();
    await act(async () => {
      await expect(run()).resolves.toMatchObject({ ok: false });
    });
    const shown = readStatus();
    expect(shown?.code).toBe('commit-refused');

    await act(async () => {
      completion.resolve(true);
      await expect(first).resolves.toEqual({ ok: true });
    });
    expect(readStatus()).toBe(shown);
  });

  it('does not resurrect a delayed refusal when both scopes leave and return', async () => {
    const { result, rerender } = renderHook(
      () => ({ invert: useInvertLayer(), curves: useApplyCurves(), footer: useCommandStatus() }),
      {
        wrapper: ({ children }) => (
          <>
            {children}
            <Footer />
          </>
        ),
      }
    );
    const completion = deferCommit();
    updateLayerByTool.mockReturnValue(completion.promise);
    const first = result.current.invert.invertActiveLayer();
    const second = result.current.curves.applyCurves(lift);
    const originalIndex = storeState.historyIndex;
    storeState.historyIndex += 1;
    rerender();
    storeState.historyIndex = originalIndex;
    rerender();

    await act(async () => {
      completion.resolve(false);
      await expect(first).resolves.toMatchObject({ ok: false });
      await expect(second).resolves.toMatchObject({ ok: false });
    });
    expect(result.current.footer).toBeNull();
    expect(result.current.curves.status).toBeNull();
  });
});

describe('Filter Gallery specifics', () => {
  /** `tempUpdateLayer` and `cancelLayerPreview` write and clear the slot, as `useLayer.ts` does. */
  const installPreviewRecords = () => {
    tempUpdateLayer.mockImplementation((({ id, toolArgs }: { id: string; toolArgs: unknown }) => {
      storeState.previewLayers.current[id] = { layer: { tmpCanvas: null }, toolArgs };
      return true;
    }) as () => boolean);
    cancelLayerPreview.mockImplementation((id: string) => {
      delete storeState.previewLayers.current[id];
    });
  };
  // `mockReset` puts back the implementations the mocks were created with.
  afterEach(() => {
    tempUpdateLayer.mockReset();
    cancelLayerPreview.mockReset();
  });

  it("replaces its own preview rather than refusing it, and discards it before Apply's commit", async () => {
    installPreviewRecords();
    const { result } = renderHook(() => useFilterGallery());
    expect(result.current.refusal).toBeNull();
    let applied!: RasterCommandResult;
    act(() => {
      expect(result.current.previewStack(invertStack)).toEqual({ ok: true });
    });
    act(() => {
      expect(result.current.previewStack(invertStack), 'its own preview is not a refusal').toEqual({ ok: true });
    });
    await act(async () => {
      applied = await result.current.applyStack(invertStack);
    });
    expect(applied).toEqual({ ok: true });
    expect(cancelLayerPreview).toHaveBeenCalledExactlyOnceWith('a');
    expect(cancelLayerPreview.mock.invocationCallOrder[0]).toBeLessThan(updateLayerByTool.mock.invocationCallOrder[0]!);
  });

  it('treats a Filter Gallery preview it did not install as another preview', () => {
    storeState.previewLayers.current = { a: { toolArgs: { toolName: 'filter' } } };
    const { result } = renderHook(() => useFilterGallery());
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(invertStack);
    });
    expect(previewed.ok ? null : previewed.refusal.code).toBe('pending-preview');
    expect(tempUpdateLayer).not.toHaveBeenCalled();
    expect(cancelLayerPreview).not.toHaveBeenCalled();
  });

  it('previews an empty stack as nothing, without a reason, and Apply says there is nothing to apply', async () => {
    const empty: FilterStack = { version: 1, filters: [] };
    const { result } = renderHook(() => useFilterGallery());
    let previewed!: RasterCommandResult;
    act(() => {
      previewed = result.current.previewStack(empty);
    });
    expect(previewed).toEqual({ ok: true });
    expect(result.current.status).toBeNull();
    expect(tempUpdateLayer).not.toHaveBeenCalled();

    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyStack(empty);
    });
    expect(applied.ok ? null : applied.refusal.code).toBe('nothing-to-apply');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('clears its own preview when a preview is refused, so the canvas never shows a refused stack', () => {
    installPreviewRecords();
    const { result, rerender } = renderHook(() => useFilterGallery());
    act(() => {
      result.current.previewStack(invertStack);
    });
    storeState.layers = { a: layer('a', { locked: true }) };
    rerender();
    act(() => {
      result.current.previewStack(invertStack);
    });
    expect(cancelLayerPreview).toHaveBeenCalledExactlyOnceWith('a');
    expect(result.current.status?.code).toBe('locked');
  });
});

describe('Curves specifics', () => {
  it('records nothing for an unchanged curve set and says there is nothing to apply', async () => {
    const { result } = renderHook(() => useApplyCurves());
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await result.current.applyCurves(IDENTITY_CURVES);
    });
    expect(applied.ok ? null : applied.refusal.code).toBe('nothing-to-apply');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });
});
