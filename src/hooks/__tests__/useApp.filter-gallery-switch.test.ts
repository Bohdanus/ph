import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../useApp.ts';
import type { ToolName } from '../../contexts/tool-types.ts';
import { lastSavedSettings } from '../../tools/settings.ts';
import { EMPTY_FILTER_STACK, type FilterStack } from '../../filters/filter-stack.ts';
import { resetDocumentGestures } from '../document-gesture.ts';
import { registerFilterGalleryDraftOwner } from '../filter-gallery-draft.ts';

/**
 * PEWORK-240: leaving the Filter Gallery discards its draft instead of committing it.
 *
 * `goToTool` commits every preview with an unscoped `commitDirtyTool()` before it switches, which
 * is right for Brightness/Contrast or Levels and wrong for the gallery: its stack is a draft on one
 * layer, and switching tools must leave that layer's own pixels and record nothing. So each open
 * gallery discards its own draft first (removing only the preview record it installed, which
 * `useFilterGallery.draft.test.tsx` pins), the remembered stack is emptied, and the commit finds
 * nothing of the draft. `goToTool` itself removes no preview.
 */
const harness = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  dispatch: vi.fn(),
  previews: { current: {} as Record<string, { toolArgs?: { toolName: string } }> },
  layerMocks: {
    createBlankLayer: vi.fn(),
    createLayerFromBitmap: vi.fn(),
    commitDirtyTool: vi.fn(() => ({})),
    cancelLayerPreview: vi.fn(),
  },
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [harness.state, harness.dispatch],
}));
vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => harness.layerMocks }));

const stack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };

function createStoreState(toolName: ToolName): Record<string, unknown> {
  return {
    canvasRef: { current: null },
    getCurrentState: () => harness.state,
    toolOverlayRef: { current: null },
    rectOverlayRef: { current: null },
    currentArgs: { current: {} },
    clearPreviewLayers: vi.fn(),
    previewLayers: harness.previews,
    toolName,
    selections: [],
    activeSelectionId: null,
  };
}

/** An open gallery's discard function, as `useFilterGallery` registers it. */
const galleryDiscard = vi.fn();
let unregister: () => void = () => undefined;

afterEach(() => unregister());

beforeEach(() => {
  vi.clearAllMocks();
  unregister = registerFilterGalleryDraftOwner({ discard: galleryDiscard, preview: () => null });
  resetDocumentGestures();
  harness.previews.current = {
    a: { toolArgs: { toolName: 'filter' } },
    b: { toolArgs: { toolName: 'levels' } },
  };
  harness.state = createStoreState('filter');
  // A tool switch answers with the tool the Store then holds.
  harness.dispatch.mockImplementation((action: { type: string; payload: unknown }) => {
    if (action.type === 'SET_TOOL_NAME') harness.state.toolName = action.payload;
  });
  lastSavedSettings.filter = { toolName: 'filter', stack };
});

describe('goToTool and the Filter Gallery draft', () => {
  it('has the open gallery discard its draft before the commit, and removes no preview itself', () => {
    expect(useApp().goToTool('reposition')).toBe(true);

    expect(galleryDiscard).toHaveBeenCalledOnce();
    // The panel is about to unmount: it is not asked to empty itself during the switch.
    expect(galleryDiscard).toHaveBeenCalledWith(false);
    expect(harness.layerMocks.cancelLayerPreview).not.toHaveBeenCalled();
    expect(harness.layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
    expect(galleryDiscard.mock.invocationCallOrder[0]).toBeLessThan(
      harness.layerMocks.commitDirtyTool.mock.invocationCallOrder[0]!
    );
    expect(harness.dispatch).toHaveBeenLastCalledWith({ type: 'SET_TOOL_NAME', payload: 'reposition' });
  });

  it('empties the remembered stack, so the gallery reopens empty', () => {
    useApp().goToTool('draw');

    expect(lastSavedSettings.filter).toEqual({ toolName: 'filter', stack: EMPTY_FILTER_STACK });
  });

  it('empties a stack that never previewed (a refused layer) as well', () => {
    harness.previews.current = {};
    useApp().goToTool('reposition');

    expect(harness.layerMocks.cancelLayerPreview).not.toHaveBeenCalled();
    expect(lastSavedSettings.filter).toEqual({ toolName: 'filter', stack: EMPTY_FILTER_STACK });
  });

  it('re-opening the gallery it already shows changes nothing and commits nothing', () => {
    expect(useApp().goToTool('filter')).toBe(true);

    expect(galleryDiscard).not.toHaveBeenCalled();
    expect(harness.layerMocks.cancelLayerPreview).not.toHaveBeenCalled();
    expect(harness.layerMocks.commitDirtyTool).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(lastSavedSettings.filter).toEqual({ toolName: 'filter', stack });
  });

  it('leaves another tool’s switch exactly as it was', () => {
    harness.state = createStoreState('levels');
    useApp().goToTool('reposition');

    expect(galleryDiscard).not.toHaveBeenCalled();
    expect(harness.layerMocks.cancelLayerPreview).not.toHaveBeenCalled();
    expect(harness.layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
    expect(lastSavedSettings.filter).toEqual({ toolName: 'filter', stack });
  });
});
