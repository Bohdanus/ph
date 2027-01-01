import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFilterGallery } from '../useFilterGallery.ts';
import { discardFilterGalleryDrafts, hasFilterGalleryDraftOwners } from '../filter-gallery-draft.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';

/**
 * PEWORK-240: a Filter Gallery stack is a draft on the layer it was first previewed on.
 *
 * The layer store is modelled closely enough to see what the user sees: `tempUpdateLayer` puts a
 * preview record on the layer and `cancelLayerPreview` removes it, as `useLayer.ts` does, so "A
 * shows its own pixels again" is asserted as "A holds no preview".
 */

/** A preview record as `tempUpdateLayer` writes it, here with no raster, so Apply has nothing to reuse. */
type Preview = { layer: { tmpCanvas: { width: number; height: number } | null }; toolArgs: { toolName: string } };
const storeState = vi.hoisted(() => {
  const state = {
    layers: {} as Record<string, unknown>,
    activeLayerId: null as string | null,
    selections: [] as unknown[],
    activeSelectionId: null as string | null,
    previewLayers: { current: {} as Record<string, Preview> },
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 3,
  };
  // The hook reads the live store through `getCurrentState`; here that is the same object.
  return Object.assign(state, { getCurrentState: () => state });
});
/** The raster `tempUpdateLayer` puts in a preview record; null leaves Apply nothing to reuse. */
const previewRaster = vi.hoisted(() => ({ current: null as { width: number; height: number } | null }));
const tempUpdateLayer = vi.hoisted(() =>
  vi.fn(({ id, toolArgs }: { id: string; toolArgs: { toolName: string } }) => {
    storeState.previewLayers.current[id] = { layer: { tmpCanvas: previewRaster.current }, toolArgs };
    return true;
  })
);
const cancelLayerPreview = vi.hoisted(() =>
  vi.fn((id: string) => {
    delete storeState.previewLayers.current[id];
  })
);
const updateLayerByTool = vi.hoisted(() => vi.fn(async (_params?: unknown): Promise<boolean> => true));

// PEWORK-1033: the Filter Gallery checks the GPU before it runs (Invert runs on the GPU only), and jsdom has
// none: the oracle stand-in runner (`oracle-webgl2-runner.ts`) is the GPU here, as in the apply-reuse test.
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  const { oracleWebGL2Runner } = await import('../../__tests__/fixtures/oracle-webgl2-runner.ts');
  return { ...actual, getWebGL2FilterRunner: () => oracleWebGL2Runner(actual) };
});

vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ tempUpdateLayer, cancelLayerPreview, updateLayerByTool }),
}));

const layer = (id: string) => ({
  id,
  name: id,
  bitmap: { width: 10, height: 10 },
  tmpCanvas: null,
  isBedrock: false,
  visible: true,
  locked: false,
  pos: { x: 0, y: 0, width: 10, height: 10 },
  presentationBounds: null,
  operations: [],
});
const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };

const onDraftDiscarded = vi.fn();
const render = () => renderHook(() => useFilterGallery({ onDraftDiscarded }));
type Rendered = ReturnType<typeof render>;

function preview({ result }: Rendered) {
  let previewed!: RasterCommandResult;
  act(() => {
    previewed = result.current.previewStack(invertStack);
  });
  return previewed;
}

async function apply({ result }: Rendered) {
  let applied!: RasterCommandResult;
  await act(async () => {
    applied = await result.current.applyStack(invertStack);
  });
  return applied;
}

const codeOf = (result: RasterCommandResult) => (result.ok ? null : result.refusal.code);

beforeEach(() => {
  vi.clearAllMocks();
  previewRaster.current = null;
  updateLayerByTool.mockImplementation(async () => true);
  storeState.layers = { a: layer('a'), b: layer('b') };
  storeState.activeLayerId = 'a';
  storeState.selections = [];
  storeState.activeSelectionId = null;
  storeState.previewLayers.current = {};
  storeState.documentId = 'doc-1';
  storeState.documentRevision = 1;
  storeState.historyIndex = 3;
});

describe('the Filter Gallery draft belongs to the layer it was previewed on', () => {
  it('previews on A and leaves B alone', () => {
    const hook = render();
    expect(preview(hook)).toEqual({ ok: true });
    expect(Object.keys(storeState.previewLayers.current)).toEqual(['a']);
  });

  it('selecting B discards A’s draft: A shows its own pixels, the stack is emptied, and nothing is recorded', async () => {
    const hook = render();
    preview(hook);

    storeState.activeLayerId = 'b';
    hook.rerender();

    expect(storeState.previewLayers.current).toEqual({});
    expect(cancelLayerPreview).toHaveBeenCalledExactlyOnceWith('a');
    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
    expect(updateLayerByTool).not.toHaveBeenCalled();

    // Apply does nothing to A or B, even if a caller still holds the old stack.
    expect(codeOf(await apply(hook))).toBe('nothing-to-apply');
    expect(updateLayerByTool).not.toHaveBeenCalled();
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    expect(storeState.previewLayers.current).toEqual({});
  });

  it('Cancel after selecting B touches neither layer', () => {
    const hook = render();
    preview(hook);
    storeState.activeLayerId = 'b';
    hook.rerender();
    cancelLayerPreview.mockClear();

    act(() => hook.result.current.cancelPreview());

    expect(storeState.previewLayers.current).toEqual({});
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('a filter added again on B is B’s draft, and Apply commits it to B only', async () => {
    const hook = render();
    preview(hook);
    storeState.activeLayerId = 'b';
    hook.rerender();

    expect(preview(hook)).toEqual({ ok: true });
    expect(Object.keys(storeState.previewLayers.current)).toEqual(['b']);
    expect(await apply(hook)).toEqual({ ok: true });

    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
      id: 'b',
      toolArgs: { toolName: 'filter', stack: invertStack },
    });
    expect(storeState.previewLayers.current).toEqual({});
  });

  it('selecting B and coming back to A does not bring the draft back', async () => {
    const hook = render();
    preview(hook);
    storeState.activeLayerId = 'b';
    hook.rerender();
    storeState.activeLayerId = 'a';
    hook.rerender();

    expect(storeState.previewLayers.current).toEqual({});
    expect(codeOf(await apply(hook))).toBe('nothing-to-apply');
    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
  });

  it('deleting A discards its draft', async () => {
    const hook = render();
    preview(hook);

    // `removeLayer` drops the layer and its preview and activates the next layer.
    delete storeState.previewLayers.current.a;
    storeState.layers = { b: layer('b') };
    storeState.activeLayerId = 'b';
    hook.rerender();

    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
    expect(codeOf(await apply(hook))).toBe('nothing-to-apply');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('deleting the last layer discards its draft', () => {
    const hook = render();
    preview(hook);

    delete storeState.previewLayers.current.a;
    storeState.layers = {};
    storeState.activeLayerId = null;
    hook.rerender();

    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a new document', { documentId: 'doc-2', documentRevision: 2 }],
    ['the same document id at a new revision', { documentRevision: 2 }],
  ])(
    'replacing the document with %s discards the draft, even when the new layer reuses its id',
    async (_label, change) => {
      const hook = render();
      preview(hook);

      // `REPLACE_DOCUMENT` empties every preview slot as it replaces the document.
      Object.assign(storeState, change);
      storeState.layers = { a: layer('a') };
      storeState.previewLayers.current = {};
      hook.rerender();

      expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
      expect(cancelLayerPreview, 'the old draft removes nothing in the new document').not.toHaveBeenCalled();
      expect(codeOf(await apply(hook))).toBe('nothing-to-apply');
      expect(updateLayerByTool).not.toHaveBeenCalled();
    }
  );

  it('never removes a preview record in another document, even the very record it installed', () => {
    const hook = render();
    preview(hook);
    const installed = storeState.previewLayers.current.a;

    storeState.documentRevision = 2;
    hook.rerender();

    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
    expect(cancelLayerPreview).not.toHaveBeenCalled();
    expect(storeState.previewLayers.current.a).toBe(installed);
  });

  it('does not apply an old preview after a same-id layer is replaced', async () => {
    const hook = render();
    preview(hook);
    const stale = hook.result.current;
    const installed = storeState.previewLayers.current.a;

    // The slot still has the old record, but the committed source layer now owns a different
    // source-less bitmap under the same id. The draft must not retarget that replacement.
    storeState.layers = { ...storeState.layers, a: layer('a') };
    hook.rerender();

    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
    expect(cancelLayerPreview).not.toHaveBeenCalled();
    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await stale.applyStack(invertStack);
    });
    expect(codeOf(applied)).toBe('nothing-to-apply');
    expect(storeState.previewLayers.current.a).toBe(installed);
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('fences callbacks from a closed draft after a new draft opens on the same layer', async () => {
    const hook = render();
    preview(hook);
    const old = hook.result.current;

    act(() => old.cancelPreview());
    expect(storeState.previewLayers.current.a).toBeUndefined();
    expect(preview(hook)).toEqual({ ok: true });
    const currentPreview = storeState.previewLayers.current.a;

    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await old.applyStack(invertStack);
    });
    act(() => old.cancelPreview());

    expect(codeOf(applied)).toBe('nothing-to-apply');
    expect(storeState.previewLayers.current.a).toBe(currentPreview);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(2);
    expect(cancelLayerPreview).toHaveBeenCalledExactlyOnceWith('a');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('keeps the draft through changes that leave its layer active, such as a new history state', async () => {
    const hook = render();
    preview(hook);

    storeState.historyIndex = 4;
    const currentA = storeState.layers.a as ReturnType<typeof layer>;
    storeState.layers = { ...storeState.layers, a: { ...currentA } };
    hook.rerender();

    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(Object.keys(storeState.previewLayers.current)).toEqual(['a']);
    expect(await apply(hook)).toEqual({ ok: true });
    expect(updateLayerByTool).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });

  it('keeps a refused stack bound to its layer, so resolving the refusal in place still applies it there', async () => {
    storeState.layers = { a: { ...layer('a'), locked: true }, b: layer('b') };
    const hook = render();
    expect(codeOf(preview(hook))).toBe('locked');

    const lockedA = storeState.layers.a as ReturnType<typeof layer>;
    storeState.layers = { ...storeState.layers, a: { ...lockedA, locked: false } };
    hook.rerender();
    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(await apply(hook)).toEqual({ ok: true });
    expect(updateLayerByTool).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });

  // PEWORK-2049: the refusal comes before the stack is looked at, so deleting the last filter used to leave an empty draft.
  it.each([
    ['emptied', [], false],
    ['left with only a hidden filter', [{ ...invertStack.filters[0]!, enabled: false }], true],
  ])('a refused stack that is %s: does it still hold the photo?', (_case, filters, held) => {
    storeState.layers = { a: { ...layer('a'), locked: true } };
    const hook = render();
    expect(hasFilterGalleryDraftOwners(), 'control: nothing held yet').toBe(false);
    expect(codeOf(preview(hook))).toBe('locked');
    expect(hasFilterGalleryDraftOwners(), 'control: a refused filter is a draft').toBe(true);

    act(() => void hook.result.current.previewStack({ version: 1, filters }));

    expect(hasFilterGalleryDraftOwners()).toBe(held);
  });

  it.each([
    ['on a locked layer that is then unlocked', true],
    ['on an ordinary layer', false],
  ])('a callback kept from before an emptied stack %s cannot bring the draft back', (_case, locked) => {
    storeState.layers = { a: { ...layer('a'), locked }, b: layer('b') };
    const hook = render();
    preview(hook);
    const kept = hook.result.current.previewStack;
    act(() => void hook.result.current.previewStack({ version: 1, filters: [] }));
    storeState.layers = {
      ...storeState.layers,
      a: { ...(storeState.layers.a as ReturnType<typeof layer>), locked: false },
    };
    hook.rerender();
    tempUpdateLayer.mockClear();

    act(() => void kept(invertStack));

    expect(tempUpdateLayer).not.toHaveBeenCalled();
    expect(hasFilterGalleryDraftOwners()).toBe(false);
    preview(hook);
    expect(tempUpdateLayer, 'control: the current callback previews').toHaveBeenCalledTimes(1);
  });

  it('applies nothing that was not previewed on the active layer', async () => {
    const hook = render();
    expect(codeOf(await apply(hook))).toBe('nothing-to-apply');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('does not call back for its own Cancel or a successful Apply', async () => {
    const hook = render();
    preview(hook);
    act(() => hook.result.current.cancelPreview());
    preview(hook);
    await apply(hook);

    storeState.activeLayerId = 'b';
    hook.rerender();
    expect(onDraftDiscarded).not.toHaveBeenCalled();
  });
});

/**
 * Race control: a cleanup removes only the exact preview record its draft installed, and a stale
 * Apply does nothing. Each case installs the draft on A, then lets a NEWER preview take A's slot
 * (an identifiable record, as `tempUpdateLayer` writes one for any tool), then delivers the old
 * draft's cleanup and Apply. The paired control runs the same cleanup while the draft still owns the
 * slot, and that cleanup does remove it.
 */
describe('race control: a cleanup removes only the preview its draft installed', () => {
  const otherStack: FilterStack = {
    version: 1,
    filters: [
      { id: 'f1', type: 'adjustment.invert', enabled: true },
      { id: 'f2', type: 'adjustment.invert', enabled: true },
    ],
  };
  const NEWER = [
    ['Curves', { toolArgs: { toolName: 'curves' } }],
    ['Filter Gallery (another stack)', { toolArgs: { toolName: 'filter', stack: otherStack } }],
  ] as const;

  /** Installs the draft on A and returns the hook as that render left it, and A's record. */
  function draftOnA() {
    const hook = render();
    preview(hook);
    const installed = storeState.previewLayers.current.a;
    expect(installed).toBeDefined();
    return { hook, stale: hook.result.current, installed };
  }

  const CLEANUPS = [
    ['Cancel from the old render', ({ stale }: ReturnType<typeof draftOnA>) => act(() => stale.cancelPreview())],
    ['the tool switch', () => act(() => discardFilterGalleryDrafts())],
    ['the unmount', ({ hook }: ReturnType<typeof draftOnA>) => hook.unmount()],
  ] as const;

  describe.each(NEWER)('a newer %s preview in A’s slot', (_label, newer) => {
    it.each(CLEANUPS)('survives %s, and nothing is recorded', (_cleanup, cleanup) => {
      const setup = draftOnA();
      const record = { ...newer };
      storeState.previewLayers.current.a = record as Preview;

      cleanup(setup);

      expect(storeState.previewLayers.current.a).toBe(record);
      expect(cancelLayerPreview).not.toHaveBeenCalled();
      expect(updateLayerByTool).not.toHaveBeenCalled();
    });

    it('survives the old Apply, which does nothing, and then the old Cancel', async () => {
      const { stale } = draftOnA();
      const record = { ...newer };
      storeState.previewLayers.current.a = record as Preview;

      let applied!: RasterCommandResult;
      await act(async () => {
        applied = await stale.applyStack(invertStack);
      });
      act(() => stale.cancelPreview());

      expect(applied.ok).toBe(false);
      expect(updateLayerByTool).not.toHaveBeenCalled();
      expect(cancelLayerPreview).not.toHaveBeenCalled();
      expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
      expect(storeState.previewLayers.current.a).toBe(record);
    });
  });

  describe('paired control: while the draft still owns A’s slot', () => {
    it.each(CLEANUPS)('%s removes the draft’s preview', (_cleanup, cleanup) => {
      const setup = draftOnA();

      cleanup(setup);

      expect(cancelLayerPreview).toHaveBeenCalledExactlyOnceWith('a');
      expect(storeState.previewLayers.current).toEqual({});
      expect(updateLayerByTool).not.toHaveBeenCalled();
    });

    it('the Apply from the old render commits the draft once, on A', async () => {
      const { stale } = draftOnA();

      let applied!: RasterCommandResult;
      await act(async () => {
        applied = await stale.applyStack(invertStack);
      });

      expect(applied).toEqual({ ok: true });
      expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
        id: 'a',
        toolArgs: { toolName: 'filter', stack: invertStack },
      });
      expect(storeState.previewLayers.current).toEqual({});
    });
  });

  it('an old Apply never commits its stack to the draft that replaced it on B', async () => {
    const { hook, stale } = draftOnA();
    storeState.activeLayerId = 'b';
    hook.rerender();
    act(() => {
      hook.result.current.previewStack(otherStack);
    });
    const bRecord = storeState.previewLayers.current.b;

    let applied!: RasterCommandResult;
    await act(async () => {
      applied = await stale.applyStack(invertStack);
    });

    expect(applied.ok ? null : applied.refusal.code).toBe('nothing-to-apply');
    expect(updateLayerByTool).not.toHaveBeenCalled();
    expect(storeState.previewLayers.current.b).toBe(bRecord);
  });

  it('a draft whose preview an undo cleared is discarded, and Apply does nothing', async () => {
    const { hook } = draftOnA();

    // Undo and redo clear every preview slot (`useHistory.ts`) as they move the history index.
    storeState.previewLayers.current = {};
    storeState.historyIndex = 2;
    hook.rerender();

    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
    expect(codeOf(await apply(hook))).toBe('nothing-to-apply');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });
});

/**
 * PEWORK-265 at the hook's boundary: what Apply hands the writer. The records here carry a raster
 * only when a test says so, so every test above this one computes, as before. With one, Apply names
 * the record and the scope it was installed in, and the writer decides whether to publish it
 * (`useFilterGallery.apply-reuse.test.tsx` runs the real writer).
 */
describe('Apply hands the writer the draft’s exact record', () => {
  const lastCall = () => updateLayerByTool.mock.calls.at(-1)![0] as unknown as Record<string, unknown>;

  it('names the record it installed and the document, layer and history scope it was installed in', async () => {
    previewRaster.current = { width: 10, height: 10 };
    const hook = render();
    preview(hook);
    const installed = storeState.previewLayers.current.a;

    expect(await apply(hook)).toEqual({ ok: true });

    expect(updateLayerByTool).toHaveBeenCalledTimes(1);
    expect(lastCall()).toEqual({
      id: 'a',
      toolArgs: { toolName: 'filter', stack: invertStack },
      expectedPreview: {
        record: installed,
        layerId: 'a',
        documentId: 'doc-1',
        documentRevision: 1,
        branchRevision: 0,
        historyIndex: 3,
      },
    });
    expect((lastCall().expectedPreview as { record: unknown }).record).toBe(installed);
    // The writer publishes the record; Apply itself removes nothing.
    expect(cancelLayerPreview).not.toHaveBeenCalled();
  });

  it('names no record when the history cursor moved since the preview: the writer computes', async () => {
    previewRaster.current = { width: 10, height: 10 };
    const hook = render();
    preview(hook);
    storeState.historyIndex = 4;
    hook.rerender();

    expect(await apply(hook)).toEqual({ ok: true });

    expect(lastCall()).toEqual({ id: 'a', toolArgs: { toolName: 'filter', stack: invertStack } });
    expect(cancelLayerPreview, 'the preview it replaces is released first').toHaveBeenCalledExactlyOnceWith('a');
  });

  it('keeps the draft and its record when the writer refuses a reused one, so Apply can be tried again', async () => {
    previewRaster.current = { width: 10, height: 10 };
    const hook = render();
    preview(hook);
    const installed = storeState.previewLayers.current.a;
    updateLayerByTool.mockImplementationOnce(async () => false);

    expect(codeOf(await apply(hook))).toBe('commit-refused');

    expect(storeState.previewLayers.current.a, 'the preview is still showing').toBe(installed);
    expect(cancelLayerPreview).not.toHaveBeenCalled();
    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(await apply(hook)).toEqual({ ok: true });
    expect(updateLayerByTool).toHaveBeenCalledTimes(2);
    expect((lastCall().expectedPreview as { record: unknown }).record).toBe(installed);
  });

  it('keeps a draft with no record when the writer refuses a computed Apply, which then computes again', async () => {
    const hook = render();
    preview(hook);
    updateLayerByTool.mockImplementationOnce(async () => false);

    expect(codeOf(await apply(hook))).toBe('commit-refused');

    expect(cancelLayerPreview, 'the preview was released before the writer computed').toHaveBeenCalledExactlyOnceWith(
      'a'
    );
    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(await apply(hook)).toEqual({ ok: true });
    expect(updateLayerByTool).toHaveBeenCalledTimes(2);
    expect(lastCall()).toEqual({ id: 'a', toolArgs: { toolName: 'filter', stack: invertStack } });
  });

  describe.each([
    ['commits', true],
    ['is refused', false],
  ])('an Apply whose writer %s after the draft was closed and replaced', (_outcome, committed) => {
    it('leaves the replacement draft, its preview and its Apply alone', async () => {
      previewRaster.current = { width: 10, height: 10 };
      const hook = render();
      preview(hook);
      const old = hook.result.current;
      let settle!: (committed: boolean) => void;
      updateLayerByTool.mockImplementationOnce(() => {
        // The writer consumes the preview it was handed before it answers.
        delete storeState.previewLayers.current.a;
        return new Promise<boolean>((resolve) => {
          settle = resolve;
        });
      });
      let first!: Promise<RasterCommandResult>;
      await act(async () => {
        first = old.applyStack(invertStack);
        old.cancelPreview();
      });
      act(() => {
        expect(hook.result.current.previewStack(invertStack)).toEqual({ ok: true });
      });
      const replacement = storeState.previewLayers.current.a;
      expect(replacement).toBeDefined();

      await act(async () => {
        settle(committed);
        await first;
      });

      expect(storeState.previewLayers.current.a, 'the replacement preview is untouched').toBe(replacement);
      expect(await apply(hook), 'and its own Apply still commits').toEqual({ ok: true });
      expect(updateLayerByTool).toHaveBeenCalledTimes(2);
      expect((lastCall().expectedPreview as { record: unknown }).record).toBe(replacement);
    });
  });

  it('a second Apply while the first is still committing is nothing, and the first commits once', async () => {
    previewRaster.current = { width: 10, height: 10 };
    const hook = render();
    preview(hook);
    let release!: (committed: boolean) => void;
    updateLayerByTool.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        })
    );
    const { applyStack } = hook.result.current;

    let first!: Promise<RasterCommandResult>;
    let second!: RasterCommandResult;
    await act(async () => {
      first = applyStack(invertStack);
      second = await applyStack(invertStack);
      release(true);
      await first;
    });

    expect(codeOf(second)).toBe('nothing-to-apply');
    expect(updateLayerByTool).toHaveBeenCalledTimes(1);
  });
});
