// PROPOSED (PEWORK-617 review). Goes in src/components/ToolbarsRight/Text/__tests__/.
// Real StoreProvider + CurrentToolProvider + real `useLayers` + the real Text bar. Only the raster processor is a spy,
// so a layer's `tmpCanvas` identity is the pixel sentinel. Every test passes at HEAD ae0018a1e.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../../contexts/useCurrentTool.tsx';
import { KeyboardEventsProvider } from '../../../../hooks/useKeyboardEvents.tsx';
import {
  claimDocumentGesture,
  releaseDocumentGesture,
  resetDocumentGestures,
} from '../../../../hooks/document-gesture.ts';
import { clearCommandStatus, commandStatusScope, useCommandStatus } from '../../../../hooks/command-status-store.ts';
import { documentFrameFromSize } from '../../../../contexts/document-frame.ts';
import { resetOpenPhysicalScopeForTests, openPhysicalScope } from '../../../../contexts/open-physical-scope.ts';
import { useLayers } from '../../../../contexts/useLayer.ts';
import type { ToolArgs } from '../../../../contexts/tool-types.ts';
import { toolProcessors, type ToolResult } from '../../../../tools/toolProcessors.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../../../util/constants.ts';
import { TextRasterInitError } from '../../../../tools/text.ts';
import Text from '../Text.tsx';

// Throws right after the Store accepted a document write, when a test arms it. Transparent otherwise.
const fault = vi.hoisted(() => ({ afterAccept: null as null | (() => void) }));
vi.mock('../../../../contexts/StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../contexts/StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      const faulting: typeof dispatch = (action) => {
        dispatch(action);
        if (action.type === 'COMMIT_DOCUMENT_EDIT') fault.afterAccept?.();
      };
      return [store, faulting] as ReturnType<typeof actual.useStore>;
    },
  };
});

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  tool: ReturnType<typeof useCurrentTool>;
  status: ReturnType<typeof useCommandStatus>;
  layers: ReturnType<typeof useLayers>;
};
const probe: { current: Probe | null } = { current: null };
const live = (): Probe => {
  if (!probe.current) throw new Error('probe not mounted');
  return probe.current;
};

function Probe() {
  const [store, dispatch] = useStore();
  const tool = useCurrentTool();
  const status = useCommandStatus();
  const layers = useLayers();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, tool, status, layers };
  });
  return null;
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

const draft = (): ToolArgs =>
  ({
    toolName: 'text',
    text: 'Hello',
    angle: 0,
    fontSize: 64,
    lineHeight: 1.1,
    rect: { x1: 0, y1: 0, x2: 100, y2: 50 },
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    color: '#000000',
    align: 'left',
  }) as ToolArgs;

function mount() {
  render(
    <StoreProvider>
      <CurrentToolProvider>
        <KeyboardEventsProvider>
          <Probe />
          <Text />
        </KeyboardEventsProvider>
      </CurrentToolProvider>
    </StoreProvider>
  );
  act(() => {
    // No measuring canvas: the mock 2D context has no getTransform, and calculateNewRect then keeps the draft's own rect.
    live().store.canvasRef.current = null;
    live().store.toolOverlayRef.current = document.createElement('canvas');
    live().dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers: {}, activeLayerId: null, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
  act(() => live().tool.setToolArgs(draft()));
}

const commit = () => fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
const layerIds = () => Object.keys(live().store.layers);
const draftText = () => (live().tool.toolArgs as { text?: string }).text;

let raster: OffscreenCanvas;
let processor: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  raster = new OffscreenCanvas(100, 50);
  processor = vi.spyOn(toolProcessors.text, 'imageProcessor').mockReturnValue(() => [raster] as unknown as ToolResult);
});

afterEach(() => {
  fault.afterAccept = null;
  resetDocumentGestures();
  clearCommandStatus();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

describe('Text Commit against the real store when the layer write is refused (PEWORK-617 scope A)', () => {
  it('a refusal keeps the exact draft and writes nothing; the retry creates one layer and one history entry', () => {
    mount();
    act(() => void claimDocumentGesture('patch-tool', 41));
    const historyBefore = live().store.history;

    commit();

    expect(layerIds()).toEqual([]);
    expect(live().store.history).toBe(historyBefore);
    expect(processor).not.toHaveBeenCalled();
    expect(draftText()).toBe('Hello');
    expect((live().tool.toolArgs as { rect?: unknown }).rect).not.toBeNull();

    act(() => releaseDocumentGesture('patch-tool', 41));
    commit();

    expect(layerIds()).toHaveLength(1);
    const created = live().store.layers[layerIds()[0]!]!;
    expect(created.tmpCanvas).toBe(raster);
    expect(live().store.history).toHaveLength(1);
    expect(live().store.history[0]).toMatchObject({ actionName: NEW_LAYER_ACTION, layerId: created.id });
    expect(live().store.activeLayerId).toBe(created.id);
    expect(draftText()).toBe('');
  });

  it('a throw keeps the draft, and the next Commit creates once', () => {
    mount();
    processor.mockImplementationOnce(() => {
      throw new Error('raster failed');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // React routes a throw from an event handler to window.onerror, which jsdom reports as a console error.
    const caught = vi.fn();
    window.addEventListener('error', caught);
    try {
      commit();
    } finally {
      window.removeEventListener('error', caught);
    }
    errors.mockRestore();

    expect(layerIds()).toEqual([]);
    expect(live().store.history).toEqual([]);
    expect(draftText()).toBe('Hello');

    commit();

    expect(layerIds()).toHaveLength(1);
    expect(live().store.history).toHaveLength(1);
    expect(draftText()).toBe('');
  });

  it('a repeated Commit after a success creates no second layer and no second history entry', () => {
    mount();
    const button = screen.getByRole('button', { name: 'Commit' });

    // Both activations land before React re-renders, so the second hits the same DOM node and the same render closure.
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    expect(layerIds()).toHaveLength(1);
    expect(live().store.history).toHaveLength(1);
    expect(processor).toHaveBeenCalledTimes(1);
  });

  it('a refused draft is not carried into a replacement document, and Commit there writes nothing', () => {
    mount();
    act(() => void claimDocumentGesture('patch-tool', 41));
    commit();
    expect(draftText()).toBe('Hello');
    act(() => releaseDocumentGesture('patch-tool', 41));

    const layers = {};
    act(() => {
      live().dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'replacement-document',
          history: [
            {
              id: 'replacement-baseline',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'none',
              documentSource: { layers, size, frame },
            },
          ],
          historyIndex: 0,
          updates: { layers, totalSize: size, documentFrame: frame, hasImage: true },
        },
      });
    });

    expect(live().store.documentId).toBe('replacement-document');
    expect(draftText() ?? '').toBe('');
    expect(screen.queryByRole('button', { name: 'Commit' })).toBeNull();
    expect(layerIds()).toEqual([]);
    expect(processor).not.toHaveBeenCalled();
    expect(live().store.history).toHaveLength(1);
  });
});

describe('what a refused Text Commit tells the user (PEWORK-1807)', () => {
  const expectNotice = (message: string) => {
    const { documentId, documentRevision, branchRevision, historyIndex, activeLayerId } = live().store;
    expect(live().status).toEqual({
      refusal: { code: 'commit-refused', message },
      scope: commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId }),
    });
  };
  const REFUSED = 'The text could not be committed. Nothing was changed.';

  it('says why a new layer was refused, and retires the reason when the retry is accepted', () => {
    mount();
    act(() => void claimDocumentGesture('patch-tool', 41));

    commit();
    expectNotice(REFUSED);

    act(() => releaseDocumentGesture('patch-tool', 41));
    commit();
    expect(layerIds()).toHaveLength(1);
    expect(live().status).toBeNull();
  });

  it('says why a change to an existing text layer was refused, and keeps the draft', () => {
    mount();
    commit();
    const id = layerIds()[0]!;
    act(() => live().tool.setToolArgs({ ...draft(), text: 'Changed', editingLayerId: id } as ToolArgs));
    act(() => void claimDocumentGesture('patch-tool', 41));
    const historyBefore = live().store.history;

    commit();

    expectNotice(REFUSED);
    expect(draftText()).toBe('Changed');
    expect(live().store.history).toBe(historyBefore);
  });

  it('explains a raster that cannot be initialised without an uncaught error, and retries', () => {
    mount();
    processor.mockImplementationOnce(() => {
      throw new TextRasterInitError();
    });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const caught = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', caught);
    try {
      commit();
    } finally {
      window.removeEventListener('error', caught);
    }

    expect(caught).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(warned).toHaveBeenCalledWith(expect.any(TextRasterInitError));
    expectNotice(REFUSED);
    expect(draftText()).toBe('Hello');
    errors.mockRestore();
    warned.mockRestore();

    commit();
    expect(layerIds()).toHaveLength(1);
  });

  it('says why when the create throws, and still surfaces the error', () => {
    mount();
    processor.mockImplementationOnce(() => {
      throw new Error('raster failed');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const caught = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', caught);
    try {
      commit();
    } finally {
      window.removeEventListener('error', caught);
    }
    errors.mockRestore();

    expect(caught).toHaveBeenCalledTimes(1);
    expectNotice(REFUSED);
    expect(draftText()).toBe('Hello');
  });
});

describe('Text Commit judges acceptance by the Store, not by what the writer did (PEWORK-1879, PEWORK-1881)', () => {
  const throwOnCommit = () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const caught = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', caught);
    try {
      commit();
    } finally {
      window.removeEventListener('error', caught);
      errors.mockRestore();
    }
    return caught;
  };

  it('spends the draft and says nothing was wrong with it when a fault follows an accepted layer', () => {
    mount();
    const overlay = live().store.toolOverlayRef.current!;
    vi.spyOn(overlay, 'getContext').mockImplementationOnce(() => {
      throw new Error('overlay unavailable');
    });

    const caught = throwOnCommit();

    expect(caught).toHaveBeenCalledTimes(1);
    expect(layerIds()).toHaveLength(1);
    expect(live().store.history).toHaveLength(1);
    expect(live().status).toBeNull();
    expect(draftText()).toBe('');
    // Nothing is left to commit again, so a retry cannot add the layer twice.
    expect(screen.queryByRole('button', { name: 'Commit' })).toBeNull();
  });

  it('keeps the draft and says why when the Store refuses a layer the writer still returned', () => {
    mount();
    const held = Symbol('decode');
    expect(openPhysicalScope().hold(held)).toBe(true);
    expect(openPhysicalScope().startDecoding(held, 'photo.png')).toBe(true);

    commit();

    expect(layerIds()).toEqual([]);
    expect(live().store.history).toEqual([]);
    expect(draftText()).toBe('Hello');
    expect(live().status?.refusal.message).toBe('The text could not be committed. Nothing was changed.');

    openPhysicalScope().release(held);
    commit();
    expect(layerIds()).toHaveLength(1);
    expect(draftText()).toBe('');
  });

  it('keeps an edit to an existing layer when the Store refuses it', () => {
    mount();
    commit();
    const id = layerIds()[0]!;
    act(() => live().tool.setToolArgs({ ...draft(), text: 'Changed', editingLayerId: id } as ToolArgs));
    const historyBefore = live().store.history;
    const held = Symbol('decode');
    expect(openPhysicalScope().hold(held)).toBe(true);
    expect(openPhysicalScope().startDecoding(held, 'photo.png')).toBe(true);

    commit();

    expect(live().store.history).toBe(historyBefore);
    expect(draftText()).toBe('Changed');
    expect(live().status?.refusal.message).toBe('The text could not be committed. Nothing was changed.');

    openPhysicalScope().release(held);
    commit();
    expect(live().store.history).toHaveLength(historyBefore.length + 1);
    expect(draftText()).toBe('');
  });
});

describe('Text Commit when another edit is accepted while its own write fails (PEWORK-2221)', () => {
  const press = () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const caught = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', caught);
    try {
      commit();
    } finally {
      window.removeEventListener('error', caught);
      errors.mockRestore();
    }
    return caught;
  };
  const draftAt = (top: number, text: string, extra: Record<string, unknown> = {}) =>
    act(() =>
      live().tool.setToolArgs({
        ...draft(),
        text,
        rect: { x1: 0, y1: top, x2: 100, y2: top + 50 },
        ...extra,
      } as ToolArgs)
    );
  /** A committed text layer that the other edit can hide without touching the open draft. */
  const otherLayer = () => {
    commit();
    return layerIds()[0]!;
  };
  /** Accepts that other edit while Text is still building its raster, then ends the build as `end` says. */
  const duringBuild = (other: string, end: () => ToolResult) => {
    processor.mockImplementationOnce(() => () => {
      live().layers.toggleVisibility(other);
      return end();
    });
  };
  const fail = (): ToolResult => {
    throw new Error('raster failed');
  };
  const built = (): ToolResult => [raster] as unknown as ToolResult;

  // Fails on purpose: the create arm takes any History change for its own acceptance and throws the draft away.
  it.fails('a create that fails keeps its draft although History moved', () => {
    mount();
    const other = otherLayer();
    draftAt(200, 'Second');
    duringBuild(other, fail);

    press();

    expect(draftText()).toBe('Second');
  });

  it('a create that fails leaves the other edit and adds no layer', () => {
    mount();
    const other = otherLayer();
    draftAt(200, 'Second');
    duringBuild(other, fail);

    press();

    expect(live().store.layers[other]!.visible).toBe(false);
    expect(layerIds()).toHaveLength(1);
  });

  // Fails on purpose: the create publishes the layers it read before the other edit, so the hidden layer is shown
  // again while History still records it as hidden.
  it.fails('a create that succeeds does not undo the other edit', () => {
    mount();
    const other = otherLayer();
    draftAt(200, 'Second');
    duringBuild(other, built);

    press();

    expect(live().store.layers[other]!.visible).toBe(false);
  });

  it('a replacement that fails keeps its draft and the other edit', () => {
    mount();
    const edited = otherLayer();
    draftAt(200, 'Second');
    commit();
    const other = layerIds().find((id) => id !== edited)!;
    draftAt(0, 'Changed', { editingLayerId: edited });
    duringBuild(other, fail);

    press();

    expect(live().store.layers[other]!.visible).toBe(false);
    expect(live().store.history).toHaveLength(3);
    expect(draftText()).toBe('Changed');
    press();
    expect(live().store.history).toHaveLength(4);
    expect(draftText()).toBe('');
  });

  /** An edit of a committed layer whose accepted write is followed by a throw. Returns what reached the window. */
  const replaceThenThrow = () => {
    const edited = otherLayer();
    draftAt(0, 'Changed', { editingLayerId: edited });
    const thrown = vi.fn(() => {
      fault.afterAccept = null;
      throw new Error('observer failed');
    });
    fault.afterAccept = thrown;
    press();
    expect(thrown).toHaveBeenCalledTimes(1);
  };

  it('a replacement that throws after acceptance adds one entry, and the next Commit adds none', () => {
    mount();
    replaceThenThrow();
    expect(live().store.history).toHaveLength(2);

    if (draftText() === 'Changed') press();

    expect(live().store.history).toHaveLength(2);
    expect(draftText()).toBe('');
  });

  // Fails on purpose: unlike the create arm, the replacement arm does not spend an accepted draft when a throw follows.
  it.fails('a replacement that throws after acceptance spends its draft at once', () => {
    mount();
    replaceThenThrow();

    expect(draftText()).toBe('');
  });

  it('a replacement that changes nothing adds no entry and spends the draft', () => {
    mount();
    const edited = otherLayer();
    draftAt(0, 'Hello', { editingLayerId: edited });

    press();

    expect(live().store.history).toHaveLength(1);
    expect(draftText()).toBe('');
  });

  /** Publishes a newer draft from inside the build of the one being committed. Answers whether the build ran. */
  const newerDraftDuringBuild = () => {
    const seen = { built: false };
    processor.mockImplementationOnce(() => () => {
      seen.built = true;
      live().tool.setToolArgs({ ...draft(), text: 'Newer' } as ToolArgs);
      return built();
    });
    return seen;
  };

  it('a newer draft published during the build does not stop the older Commit', () => {
    mount();
    const seen = newerDraftDuringBuild();

    press();

    expect(seen.built).toBe(true);
    expect(live().store.history).toHaveLength(1);
  });

  // Fails on purpose: the finishing Commit clears the draft slot whatever now stands in it.
  it.fails('a newer draft published during the build is not cleared by the older Commit', () => {
    mount();
    newerDraftDuringBuild();

    press();

    expect(draftText()).toBe('Newer');
  });
});
