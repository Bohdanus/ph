/**
 * PEWORK-2046: ordinary Copy is refused while the Filter Gallery owns a draft, until Apply or Cancel settles it.
 *
 * The store, `useLayers`, `useFilterGallery` (so the draft is registered by the gallery itself) and the selection copy are
 * real; the filter processor and the composite renderer are stubbed, because jsdom has no pixels.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  const { oracleWebGL2Runner } = await import('../../__tests__/fixtures/oracle-webgl2-runner.ts');
  return { ...actual, getWebGL2FilterRunner: () => oracleWebGL2Runner(actual) };
});
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { pageView } from '../open-physical-scope.ts';
import { useFilterGallery } from '../../hooks/useFilterGallery.ts';
import { hasPendingGalleryDraft, registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import { clearCommandStatus, reportAppendRefusal, useCommandStatus } from '../../hooks/command-status-store.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { LOCK_LAYER_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const MESSAGE = 'Apply or cancel the filter before copying.';
const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };
const hiddenStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: false }] };
const emptyStack: FilterStack = { version: 1, filters: [] };

function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    gallery: useFilterGallery({}),
    clipboard: useSelectionClipboard(),
    status: useCommandStatus(),
  };
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  clearCommandStatus();
  vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation(() => () => [
    new OffscreenCanvas(SIZE.width, SIZE.height),
  ]);
});

afterEach(() => {
  cleanup();
  clearCommandStatus();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A one-layer document with a composite on its canvas, a 2x2 selection and an earlier Copy in the app clipboard. */
function setup() {
  const hook = renderHook(useEditor, { wrapper: StoreProvider });
  const { result } = hook;
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    result.current.store.canvasRef.current = composite;
    result.current.dispatch({
      type: 'COMMIT_SELECTION',
      payload: createCommittedRectangleSelection({
        id: 'selection',
        rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
        imageSize: SIZE,
      })!,
    });
  });
  act(() => {
    expect(result.current.clipboard.copyActiveSelection()).toBe(true);
  });
  return hook;
}
type Harness = ReturnType<typeof setup>;

const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const selection = (harness: Harness) => live(harness).selections.find((candidate) => candidate.id === 'selection')!;
const preview = (harness: Harness, stack: FilterStack = invertStack) =>
  act(() => {
    expect(harness.result.current.gallery.previewStack(stack).ok).toBe(true);
  });

/** A second, ordinary layer above the Background, which is made active: only such a layer can be locked. */
function addLayer(harness: Harness) {
  const before = new Set(Object.keys(live(harness).layers));
  act(() => {
    harness.result.current.layers.createBlankLayer(
      { color: '#000000', opacity: 1, pos: { x: 0, y: 0, ...SIZE } },
      false
    );
  });
  const layerId = Object.keys(live(harness).layers).find((id) => !before.has(id))!;
  act(() => {
    harness.result.current.layers.setActiveLayer(layerId);
  });
  return layerId;
}

/** Copy as the shortcut asks (no argument) or as a tool bar's button does (its own selection). */
function copy(harness: Harness, caller: 'shortcut' | 'button' = 'shortcut') {
  let answer = false;
  act(() => {
    const { copyActiveSelection } = harness.result.current.clipboard;
    answer = caller === 'shortcut' ? copyActiveSelection() : copyActiveSelection(selection(harness));
  });
  return answer;
}

function held(harness: Harness) {
  const state = live(harness);
  const layerId = state.activeLayerId!;
  return {
    clipboard: state.selectionClipboard,
    history: state.history,
    historyIndex: state.historyIndex,
    selection: selection(harness),
    draft: harness.result.current.store.previewLayers.current[layerId],
  };
}

describe('Copy while the Filter Gallery owns a draft', () => {
  it.each(['shortcut', 'button'] as const)('refuses the %s, says why, and changes and allocates nothing', (caller) => {
    const harness = setup();
    // Any selection mark left by the earlier Copy must not be what hides a second one.
    preview(harness);
    const before = held(harness);
    expect(before.draft).toBeDefined();
    const retried = vi.spyOn(pageView(), 'retryUnsettledMemory');
    const claimed = vi.spyOn(pageView(), 'holdHeavy');
    const made = vi.fn();
    const Real = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(width: number, height: number) {
          super(width, height);
          made();
        }
      }
    );
    const errors = vi.spyOn(console, 'error');

    expect(copy(harness, caller)).toBe(false);

    const after = held(harness);
    for (const key of Object.keys(before) as (keyof typeof before)[]) expect(after[key], key).toBe(before[key]);
    expect(harness.result.current.status?.refusal).toEqual({ code: 'filter-draft-pending', message: MESSAGE });
    expect(made).not.toHaveBeenCalled();
    expect(claimed).not.toHaveBeenCalled();
    expect(retried).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it('refuses a draft whose filters are all hidden: it is still waiting for Apply or Cancel', () => {
    const harness = setup();
    preview(harness, hiddenStack);
    const clipboard = live(harness).selectionClipboard;

    expect(copy(harness)).toBe(false);

    expect(live(harness).selectionClipboard).toBe(clipboard);
    expect(harness.result.current.status?.refusal.message).toBe(MESSAGE);
  });

  it('copies again after Cancel, and the reason leaves with the draft', () => {
    const harness = setup();
    preview(harness);
    const clipboard = live(harness).selectionClipboard;
    expect(copy(harness)).toBe(false);

    act(() => harness.result.current.gallery.cancelPreview());

    expect(harness.result.current.status).toBeNull();
    expect(copy(harness)).toBe(true);
    expect(live(harness).selectionClipboard).not.toBe(clipboard);
  });

  it('copies again after Apply, and the reason leaves with the draft', async () => {
    const harness = setup();
    preview(harness);
    const clipboard = live(harness).selectionClipboard;
    expect(copy(harness)).toBe(false);

    await act(async () => {
      expect((await harness.result.current.gallery.applyStack(invertStack)).ok).toBe(true);
    });

    expect(harness.result.current.status).toBeNull();
    expect(copy(harness)).toBe(true);
    expect(live(harness).selectionClipboard).not.toBe(clipboard);
  });

  it('copies with the gallery open and no filter in it, before and after one is deleted', () => {
    const harness = setup();
    expect(copy(harness)).toBe(true);
    preview(harness);
    expect(copy(harness)).toBe(false);

    preview(harness, emptyStack);

    expect(harness.result.current.status).toBeNull();
    expect(copy(harness)).toBe(true);
  });

  it.each(['before', 'after'] as const)(
    'copies again once the last filter is deleted on a layer locked %s it was added',
    (locked) => {
      const harness = setup();
      const layerId = addLayer(harness);
      const lock = () =>
        act(() => {
          harness.result.current.layers.updateLayer(layerId, { locked: true }, LOCK_LAYER_ACTION);
        });
      const show = (stack: FilterStack) => {
        act(() => {
          harness.result.current.gallery.previewStack(stack);
        });
      };
      if (locked === 'before') lock();
      show(invertStack);
      if (locked === 'after') lock();
      expect(live(harness).layers[layerId]!.locked).toBe(true);
      expect(copy(harness)).toBe(false);
      expect(harness.result.current.status?.refusal.message).toBe(MESSAGE);

      // The locked layer refuses the emptied stack too, so the panel is left with nothing to Apply or Cancel.
      show(emptyStack);

      expect(harness.result.current.status).toBeNull();
      expect(copy(harness)).toBe(true);
    }
  );

  it('answers a release that is executing first, without the filter’s reason', () => {
    const harness = setup();
    preview(harness);
    const before = held(harness);

    expect(pageView().runRelease(() => copy(harness))).toBe(false);

    expect(harness.result.current.status).toBeNull();
    expect(live(harness).selectionClipboard).toBe(before.clipboard);
    // Once it has closed, the draft is what refuses.
    expect(copy(harness)).toBe(false);
    expect(harness.result.current.status?.refusal.message).toBe(MESSAGE);
  });

  it('takes down only its own reason: another command’s stays on screen when the gallery renders', () => {
    const harness = setup();
    const other = { code: 'over-memory-budget', message: 'Not copied: not enough memory.' } as const;
    act(() => reportAppendRefusal(other, 'scope'));

    preview(harness, emptyStack);
    act(() => harness.result.current.gallery.cancelPreview());

    expect(harness.result.current.status?.refusal).toBe(other);
  });
});

describe('what counts as a pending Gallery draft', () => {
  const current = { documentId: 'doc', documentRevision: 1 };

  it('is not a filter dialog or a held Smudge, which register without answering for the gallery', () => {
    const end = registerFilterGalleryDraftOwner({ discard: () => undefined, preview: () => null });
    try {
      expect(hasPendingGalleryDraft(current)).toBe(false);
      const harness = setup();
      expect(copy(harness)).toBe(true);
    } finally {
      end();
    }
  });

  it('is not a draft left from another document or an earlier revision of this one', () => {
    const harness = setup();
    preview(harness);
    const { documentId, documentRevision } = live(harness);

    expect(hasPendingGalleryDraft({ documentId, documentRevision })).toBe(true);
    expect(hasPendingGalleryDraft({ documentId: `${documentId}-other`, documentRevision })).toBe(false);
    expect(hasPendingGalleryDraft({ documentId, documentRevision: documentRevision + 1 })).toBe(false);

    harness.unmount();
    expect(hasPendingGalleryDraft({ documentId, documentRevision })).toBe(false);
  });
});
