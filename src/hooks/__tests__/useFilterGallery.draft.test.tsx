import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFilterGallery } from '../useFilterGallery.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';

/**
 * PEWORK-240: a Filter Gallery stack is a draft on the layer it was first previewed on.
 *
 * The layer store is modelled closely enough to see what the user sees: `tempUpdateLayer` puts a
 * preview record on the layer and `cancelLayerPreview` removes it, as `useLayer.ts` does, so "A
 * shows its own pixels again" is asserted as "A holds no preview".
 */

type Preview = { toolArgs: { toolName: string } };
const storeState = vi.hoisted(() => ({
  layers: {} as Record<string, unknown>,
  activeLayerId: null as string | null,
  selections: [] as unknown[],
  activeSelectionId: null as string | null,
  previewLayers: { current: {} as Record<string, Preview> },
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 0,
  historyIndex: 3,
}));
const tempUpdateLayer = vi.hoisted(() =>
  vi.fn(({ id, toolArgs }: { id: string; toolArgs: { toolName: string } }) => {
    storeState.previewLayers.current[id] = { toolArgs };
    return true;
  })
);
const cancelLayerPreview = vi.hoisted(() =>
  vi.fn((id: string) => {
    delete storeState.previewLayers.current[id];
  })
);
const updateLayerByTool = vi.hoisted(() => vi.fn(async (): Promise<boolean> => true));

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

      Object.assign(storeState, change);
      storeState.layers = { a: layer('a') };
      hook.rerender();

      expect(storeState.previewLayers.current).toEqual({});
      expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
      expect(codeOf(await apply(hook))).toBe('nothing-to-apply');
      expect(updateLayerByTool).not.toHaveBeenCalled();
    }
  );

  it('keeps the draft through changes that leave its layer active, such as a new history state', async () => {
    const hook = render();
    preview(hook);

    storeState.historyIndex = 4;
    storeState.layers = { ...storeState.layers, a: { ...layer('a') } };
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

    storeState.layers = { a: layer('a'), b: layer('b') };
    hook.rerender();
    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(await apply(hook)).toEqual({ ok: true });
    expect(updateLayerByTool).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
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
