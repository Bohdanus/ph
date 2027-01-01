/**
 * The two writers of a Text draft, `createLayerFromTool` and `replaceLayerSource`, answer a layer only when the Store accepted it
 * (PEWORK-1672, PEMSG-11263, PEMSG-11295; the failure is PEWORK-1881's). A write the Store refuses leaves the draft, the overlay,
 * the preview, the timeline and the pixels as they were, and gives back only the private raster that it had built. A semantic
 * command that holds the page flushes its own Text through `owned`, the operation the Store's authority issued: believed only while
 * it is the current, ready one, and then spending its one permit on the exact action. An independent write made meanwhile, from inside
 * the build, is refused. Mounted Store, real page scope and editor authority.
 */
import { act, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { clearTextRasterCache, textRasterCacheHoldings } from '../../tools/text.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { NEW_LAYER_ACTION, REPLACE_LAYER_SOURCE_ACTION } from '../../util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createEditorAuthority, isAdmittedOperation, type EditorAuthority } from '../editor-authority.ts';
import type { Layer } from '../layer-types.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests, type RefusalReason } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { useLayers, type OwnedSubmit } from '../useLayer.ts';

const created = vi.hoisted(() => ({ authorities: [] as unknown[] }));
const building = vi.hoisted(() => ({
  planning: null as null | (() => void),
  item: null as null | (() => void),
  permit: null as null | (() => void),
}));
vi.mock('../history-append.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-append.ts')>();
  return {
    ...actual,
    planHistoryAppend: (...args: Parameters<typeof actual.planHistoryAppend>) => {
      building.planning?.();
      return actual.planHistoryAppend(...args);
    },
  };
});
vi.mock('../history-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-utils.ts')>();
  return {
    ...actual,
    createHistoryItem: (...args: Parameters<typeof actual.createHistoryItem>) => {
      building.item?.();
      return actual.createHistoryItem(...args);
    },
  };
});
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  return {
    ...actual,
    submitOwnWrite: (...args: Parameters<typeof actual.submitOwnWrite>) => {
      building.permit?.();
      return actual.submitOwnWrite(...args);
    },
    createEditorAuthority: (...args: Parameters<typeof actual.createEditorAuthority>) => {
      const authority = actual.createEditorAuthority(...args);
      created.authorities.push(authority);
      return authority;
    },
  };
});

// Faults a test arms: the Store's dispatch throwing before it accepted the write, or after it did, and the presentation request that
// follows an accepted layer. Transparent unless armed.
const retired = vi.hoisted(() => ({ canvases: [] as object[] }));
vi.mock('../retire-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../retire-canvas.ts')>();
  return {
    ...actual,
    retireCanvas: (canvas: { width: number; height: number }) => {
      retired.canvases.push(canvas);
      actual.retireCanvas(canvas);
    },
  };
});
const faults = vi.hoisted(() => ({
  beforeDispatch: null as null | (() => void),
  afterDispatch: null as null | (() => void),
  presentation: null as null | (() => void),
}));
vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      const seen = new Proxy(store, {
        get: (target, key, receiver) =>
          key === 'promoteLayerPresentation'
            ? (...args: Parameters<typeof store.promoteLayerPresentation>) => {
                faults.presentation?.();
                return store.promoteLayerPresentation(...args);
              }
            : Reflect.get(target, key, receiver),
      });
      const thrown: typeof dispatch = (action) => {
        faults.beforeDispatch?.();
        dispatch(action);
        if (action.type === 'COMMIT_DOCUMENT_EDIT') faults.afterDispatch?.();
      };
      return [seen, thrown] as ReturnType<typeof actual.useStore>;
    },
  };
});

function Providers({ children }: PropsWithChildren) {
  return (
    <StoreProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </StoreProvider>
  );
}

function setup() {
  clearTextRasterCache();
  installTrackedCanvas();
  const real = toolProcessors.text.imageProcessor;
  const build = { during: null as (() => void) | null, rasters: [] as Array<{ width: number; height: number }> };
  const processor = vi.spyOn(toolProcessors.text, 'imageProcessor').mockImplementation(function (
    this: unknown,
    ...args: Parameters<typeof real>
  ) {
    build.during?.();
    const run = real.apply(this, args);
    return ((...inner: Parameters<typeof run>) => {
      const built = run(...inner);
      build.rasters.push(built[0]);
      return built;
    }) as typeof run;
  });
  const overlay = document.createElement('canvas');
  const before = created.authorities.length;
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), tool: useCurrentTool() };
    },
    { wrapper: Providers }
  );
  const authority = created.authorities[before] as EditorAuthority;

  act(() => {
    const size = { width: 96, height: 60 };
    result.current.store.toolOverlayRef.current = overlay;
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { totalSize: size, documentFrame: documentFrameFromSize(size), hasImage: true },
    });
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
  });
  const publishDraft = (patch: Record<string, unknown>) => {
    act(() => {
      const text = result.current.tool.getToolArgs('text');
      if (!text) throw new Error('The Text tool was not selected');
      result.current.tool.setToolArgs({ ...text, ...patch } as typeof text);
    });
    const draft = result.current.tool.getToolArgs('text');
    if (!draft) throw new Error('The Text draft was not published');
    return draft;
  };
  publishDraft({
    kind: 'paragraph',
    text: 'Keep this draft',
    rect: { x1: 4, y1: 3, x2: 54, y2: 28 },
    placeholderUntouched: false,
  });
  const live = () => result.current.store.getCurrentState();
  const overlayContext = vi.spyOn(overlay, 'getContext');
  return { result, authority, processor, build, overlayContext, publishDraft, live };
}
type Setup = ReturnType<typeof setup>;

function expectCachedTextIntact(raster: { width: number; height: number }) {
  expect(raster).toBeInstanceOf(TrackedCanvas);
  const canvas = raster as TrackedCanvas;
  expect(textRasterCacheHoldings()).toContain(canvas);
  expect([canvas.width, canvas.height]).toEqual(canvas.constructedAs);
  expect(canvas.width * canvas.height).toBeGreaterThan(0);
  expect(zeroings(canvas)).toBe('0w/0h');
}

function takePage(label: string) {
  const taken = openPhysicalScope().holdOperation(label);
  if (!('held' in taken)) throw new Error(`the page was refused: ${taken.refused}`);
  return taken.held;
}

function takeOwn(authority: EditorAuthority, label = 'undo') {
  const taken = authority.holdOperation(label);
  if (!('held' in taken)) throw new Error(`the operation was refused: ${taken.refused}`);
  return taken.held;
}

function listen() {
  const told: Array<RefusalReason | undefined> = [];
  const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));
  return { told, stop };
}

/** Commits the Text draft as the flush of a command would: through `commitDirtyTool`, the one entry the History flush uses. */
function flush(test: Setup, owned?: OwnedSubmit) {
  let committed: ReturnType<Setup['result']['current']['layers']['commitDirtyTool']> = null;
  act(() => {
    committed = test.result.current.layers.commitDirtyTool(false, undefined, owned ? { owned } : {});
  });
  return committed as ReturnType<Setup['result']['current']['layers']['commitDirtyTool']>;
}

/** A layer created from the draft, accepted, and the Text tool reopened on it with other text. */
function editingAnAcceptedLayer(test: Setup): { layer: Layer; draft: ReturnType<Setup['publishDraft']> } {
  const draft = test.result.current.tool.getToolArgs('text');
  let layer: Layer | null = null;
  act(() => {
    layer = test.result.current.layers.createLayerFromTool({ args: draft! });
  });
  if (!layer) throw new Error('The first layer was not accepted');
  const accepted = layer as Layer;
  const reopened = test.publishDraft({
    text: 'Changed text',
    rect: { x1: 4, y1: 3, x2: 54, y2: 28 },
    editingLayerId: accepted.id,
    placeholderUntouched: false,
  });
  return { layer: accepted, draft: reopened };
}

afterEach(() => {
  clearTextRasterCache();
  retired.canvases.length = 0;
  faults.beforeDispatch = faults.afterDispatch = faults.presentation = null;
  building.planning = building.item = building.permit = null;
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a new Text layer', () => {
  it('is refused before anything is built while a command that is not the flush holds the page, and said once', () => {
    const test = setup();
    const draft = test.result.current.tool.getToolArgs('text');
    const before = test.live();
    const command = takePage('undo');
    const { told, stop } = listen();

    let made: Layer | null | undefined;
    act(() => {
      made = test.result.current.layers.createLayerFromTool({ args: draft! });
    });
    expect(made).toBeNull();
    expect(test.processor, 'no raster was built').not.toHaveBeenCalled();
    expect(test.overlayContext).not.toHaveBeenCalled();
    expect(test.live().history).toBe(before.history);
    expect(test.live().layers).toBe(before.layers);
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    stop();

    command.release();
    act(() => {
      made = test.result.current.layers.createLayerFromTool({ args: draft! });
    });
    expect(made).not.toBeNull();
    expect(told, 'the refusal that was said is the page\u2019s notice').toHaveLength(0);
  });

  it('is refused at the Store after the build, and then keeps the draft, the overlay and the timeline and keeps the shared cached raster intact', () => {
    const test = setup();
    const draft = test.result.current.tool.getToolArgs('text');
    const before = test.live();
    let command: ReturnType<typeof takePage> | null = null;
    // The page is taken after the entry has looked and while the raster is built: the Store refuses the write at its dispatch.
    test.build.during = () => {
      command ??= takePage('undo');
    };

    let made: Layer | null | undefined;
    act(() => {
      made = test.result.current.layers.createLayerFromTool({ args: draft! });
    });
    expect(command, 'the page was taken during the build').not.toBeNull();
    expect(made, 'a refused write is not a layer').toBeNull();
    expect(test.live().history).toBe(before.history);
    expect(test.live().layers).toBe(before.layers);
    expect(test.live().hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    expect(test.overlayContext, 'the overlay was not cleared').not.toHaveBeenCalled();
    expect(test.build.rasters).toHaveLength(1);
    expectCachedTextIntact(test.build.rasters[0]!);

    test.build.during = null;
    (command as unknown as { release(): void }).release();
    act(() => {
      made = test.result.current.layers.createLayerFromTool({ args: draft! });
    });
    expect(made, 'a fresh retry is accepted').not.toBeNull();
    expect(test.build.rasters.at(-1)).toBe(test.build.rasters[0]);
    expectCachedTextIntact(test.build.rasters.at(-1)!);
    expect(test.live().history).toHaveLength(before.history.length + 1);
  });

  it('is created once by the flush of the command that holds the page, with its permit spent on that exact action, and an independent write made while it builds is refused', () => {
    const test = setup();
    const before = test.live();
    const command = takeOwn(test.authority);
    const taken = vi.spyOn(test.authority, 'takePermit');
    test.build.during = () => {
      // A write that is not the flush's: it comes from inside the build, with the command's own permit still unspent.
      test.result.current.dispatch({ type: 'SET_FILE_NAME', payload: 'renamed-during-build.png' });
    };

    const committed = flush(test, command);

    expect(committed).not.toBeNull();
    expect(Object.keys(committed ?? {})).toHaveLength(1);
    const spent = taken.mock.calls.filter(([action], index) => taken.mock.results[index]?.value === true && action);
    expect(spent, 'one permit was spent').toHaveLength(1);
    expect(spent[0]?.[0].type).toBe('COMMIT_DOCUMENT_EDIT');
    expect(test.live().history).toHaveLength(before.history.length + 1);
    expect(test.live().history.at(-1)?.actionName).toBe(NEW_LAYER_ACTION);
    expect(test.live().fileName, 'the independent write was refused').toBe(before.fileName);
    expect(
      test.result.current.tool.getToolArgs('text')?.rect,
      'the draft was consumed by the accepted flush'
    ).toBeNull();
  });

  it('is refused before the dispatch when the command ends while the draft is built (no permit is given), and keeps everything', () => {
    const test = setup();
    const draft = test.result.current.tool.getToolArgs('text');
    const before = test.live();
    const command = takeOwn(test.authority);
    test.build.during = () => command.release();

    const committed = flush(test, command);

    expect(committed).toBeNull();
    expect(test.live().history).toBe(before.history);
    expect(test.live().layers).toBe(before.layers);
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    expect(test.overlayContext).not.toHaveBeenCalled();
    expect(test.build.rasters).toHaveLength(1);
    expectCachedTextIntact(test.build.rasters[0]!);
    command.release();
  });

  it('is not flushed without the permit by the same command: the page is held against every write that is not the flush', () => {
    const test = setup();
    const draft = test.result.current.tool.getToolArgs('text');
    const before = test.live();
    const command = takeOwn(test.authority);
    test.processor.mockClear();

    expect(flush(test)).toBeNull();
    expect(test.processor).not.toHaveBeenCalled();
    expect(test.live().history).toBe(before.history);
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    command.release();
  });

  it('is never flushed as the owned write of another tool: the command\u2019s flush is the Text draft alone', () => {
    const test = setup();
    const before = test.live();
    act(() => test.result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'draw' }));
    const afterSwitch = test.live();
    const command = takeOwn(test.authority);
    const taken = vi.spyOn(test.authority, 'takePermit');

    expect(flush(test, command)).toBeNull();
    expect(taken).not.toHaveBeenCalled();
    expect(test.live().history).toBe(afterSwitch.history);
    expect(afterSwitch.history).toBe(before.history);
    expect(afterSwitch.toolName).toBe('draw');
    command.release();
  });

  it('is never flushed as the owned write of one layer: the command\u2019s flush owns no single layer, and the preview is left as it was', () => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    const preview = { layer } as never;
    test.result.current.store.previewLayers.current[layer.id] = preview;
    const before = test.live();
    const draft = test.result.current.tool.getToolArgs('text');
    const command = takeOwn(test.authority);
    const taken = vi.spyOn(test.authority, 'takePermit');
    test.processor.mockClear();

    let committed: unknown = 'not asked';
    act(() => {
      committed = test.result.current.layers.commitDirtyTool(false, layer.id, { owned: command });
    });

    expect(committed).toBeNull();
    expect(test.processor, 'nothing was built').not.toHaveBeenCalled();
    expect(test.result.current.store.previewLayers.current[layer.id], 'the preview is still there').toBe(preview);
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    expect(test.live().history).toBe(before.history);
    expect(taken).not.toHaveBeenCalled();
    command.release();
  });
});

describe('a replaced Text source', () => {
  it('is refused at the Store after the build, and keeps the preview, the layer and the draft, giving back only its own raster', () => {
    const test = setup();
    const { layer, draft } = editingAnAcceptedLayer(test);
    const preview = { layer } as never;
    test.result.current.store.previewLayers.current[layer.id] = preview;
    const before = test.live();
    test.build.rasters.length = 0;
    let command: ReturnType<typeof takePage> | null = null;
    test.build.during = () => {
      command ??= takePage('undo');
    };

    let replaced: Layer | null | undefined;
    act(() => {
      replaced = test.result.current.layers.replaceLayerSource(layer.id, {
        kind: 'tool',
        args: { ...(draft as object), editingLayerId: undefined, text: 'Changed text' } as never,
        pos: { ...layer.pos },
      });
    });
    expect(command, 'the page was taken during the build').not.toBeNull();
    expect(replaced).toBeNull();
    expect(test.result.current.store.previewLayers.current[layer.id], 'the preview stays').toBe(preview);
    expect(test.live().layers).toBe(before.layers);
    expect(test.live().history).toBe(before.history);
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    expect(test.build.rasters).toHaveLength(1);
    expectCachedTextIntact(test.build.rasters[0]!);
    (command as unknown as { release(): void }).release();
  });

  it('is accepted by the retry, and only then is the preview it consumed dropped', () => {
    const test = setup();
    const { layer, draft } = editingAnAcceptedLayer(test);
    const preview = { layer } as never;
    test.result.current.store.previewLayers.current[layer.id] = preview;
    const before = test.live();

    let replaced: Layer | null | undefined;
    act(() => {
      replaced = test.result.current.layers.replaceLayerSource(layer.id, {
        kind: 'tool',
        args: { ...(draft as object), editingLayerId: undefined, text: 'Changed text' } as never,
        pos: { ...layer.pos },
      });
    });
    expect(replaced).not.toBeNull();
    expect(test.result.current.store.previewLayers.current[layer.id]).toBeUndefined();
    expect(test.live().history).toHaveLength(before.history.length + 1);
    expect(test.live().history.at(-1)?.actionName).toBe(REPLACE_LAYER_SOURCE_ACTION);
  });

  it('is replaced once by the flush of the command that holds the page, and an independent write from inside the build is refused', () => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    const before = test.live();
    const command = takeOwn(test.authority);
    const taken = vi.spyOn(test.authority, 'takePermit');
    test.build.during = () => {
      test.result.current.dispatch({ type: 'SET_FILE_NAME', payload: 'renamed-during-replace.png' });
    };

    const committed = flush(test, command);

    expect(committed).not.toBeNull();
    expect(taken.mock.results.filter((result) => result.value === true)).toHaveLength(1);
    expect(test.live().history).toHaveLength(before.history.length + 1);
    expect(test.live().history.at(-1)?.actionName).toBe(REPLACE_LAYER_SOURCE_ACTION);
    expect(test.live().layers[layer.id]?.source).not.toBe(before.layers[layer.id]?.source);
    expect(test.live().fileName).toBe(before.fileName);
  });

  it('is a no-op when the source is the same: the preview it names is dropped, no permit is asked and no History entry is made', () => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    const preview = { layer } as never;
    test.result.current.store.previewLayers.current[layer.id] = preview;
    const before = test.live();
    const command = takeOwn(test.authority);
    const taken = vi.spyOn(test.authority, 'takePermit');

    let answered: Layer | null | undefined;
    act(() => {
      answered = test.result.current.layers.replaceLayerSource(
        layer.id,
        { ...(layer.source as object), kind: 'tool' } as never,
        command
      );
    });
    expect(answered).toBe(test.live().layers[layer.id]);
    expect(taken).not.toHaveBeenCalled();
    expect(test.live().history).toBe(before.history);
    expect(test.result.current.store.previewLayers.current[layer.id]).toBeUndefined();
  });
});

/**
 * Three drafts that write nothing: a new draft emptied of its text, a placeholder never typed into, and a draft that names a layer
 * which is no longer a Text layer. A flush closes each of them locally, with no Store write to refuse, so the only thing that can
 * keep an independent flush (a Save, a click-away) from discarding the draft while a command holds the page is the entry of
 * `commitDirtyTool` (PEMSG-11339).
 */
const draftsThatWriteNothing: Array<[string, Record<string, unknown>]> = [
  ['a new draft emptied of its text', { text: '', placeholderUntouched: false }],
  ['a placeholder that was never typed into', { text: 'Type here', placeholderUntouched: true }],
  ['a draft that names a layer that is not a Text layer', { text: 'Gone', editingLayerId: 'ghost-layer' }],
];

describe('a Text draft that writes nothing', () => {
  const open = (test: Setup, patch: Record<string, unknown>) =>
    test.publishDraft({ rect: { x1: 4, y1: 3, x2: 54, y2: 28 }, ...patch });

  it.each(draftsThatWriteNothing)(
    'is kept as it is by a public flush while a command holds the page: %s',
    (_name, patch) => {
      const test = setup();
      const draft = open(test, patch);
      const before = test.live();
      test.overlayContext.mockClear();
      const command = takePage('undo');

      expect(flush(test), 'the independent flush is refused').toBeNull();
      expect(test.result.current.tool.getToolArgs('text'), 'the draft is the very same one').toBe(draft);
      expect(test.overlayContext, 'the overlay was not cleared').not.toHaveBeenCalled();
      expect(test.live().history).toBe(before.history);
      expect(test.live().layers).toBe(before.layers);

      command.release();
      expect(flush(test), 'and closes it once the command is over').not.toBeNull();
      expect(test.result.current.tool.getToolArgs('text')).not.toBe(draft);
      expect(test.overlayContext).toHaveBeenCalled();
    }
  );

  it.each(draftsThatWriteNothing)(
    'is closed by the flush of the command that holds the page, which has nothing to submit: %s',
    (_name, patch) => {
      const test = setup();
      const draft = open(test, patch);
      const command = takeOwn(test.authority);
      const taken = vi.spyOn(test.authority, 'takePermit');

      expect(flush(test, command), 'the command\u2019s own flush is not refused').not.toBeNull();
      expect(taken, 'nothing was written, so no permit was spent').not.toHaveBeenCalled();
      expect(test.result.current.tool.getToolArgs('text')).not.toBe(draft);
      expect(test.overlayContext).toHaveBeenCalled();
    }
  );
});

/**
 * A genuine operation of another Store, ready and admitted by the module-wide question, is not this Store's command (PEMSG-11389,
 * PEMSG-11390): the page is one and that operation does hold it, but this Store never issued it and would refuse its permit. Every
 * flush that claims it is refused at the entry, including the branches that write nothing and so reach no Store gate.
 */
describe('a genuine operation of another Store', () => {
  const variants: Array<[string, Record<string, unknown>]> = [['a draft with text', {}], ...draftsThatWriteNothing];

  it.each(variants)(
    'is refused at the entry and leaves the draft, the overlay and the timeline as they were: %s',
    (_name, patch) => {
      const test = setup();
      const draft = test.publishDraft({ rect: { x1: 4, y1: 3, x2: 54, y2: 28 }, ...patch });
      const before = test.live();
      const command = takeOwn(createEditorAuthority());
      expect(isAdmittedOperation(command), 'it is a real, ready operation').toBe(true);
      test.overlayContext.mockClear();
      test.processor.mockClear();

      expect(flush(test, command)).toBeNull();

      expect(test.processor, 'nothing was built').not.toHaveBeenCalled();
      expect(test.result.current.tool.getToolArgs('text'), 'the draft is the very same one').toBe(draft);
      expect(test.overlayContext, 'the overlay was not cleared').not.toHaveBeenCalled();
      expect(test.live().history).toBe(before.history);
      expect(test.live().layers).toBe(before.layers);
      command.release();
    }
  );

  it('is refused by each writer of a Text draft on its own, before it builds anything', () => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    const command = takeOwn(createEditorAuthority());
    const before = test.live();
    test.processor.mockClear();

    let made: Layer | null | undefined;
    let replaced: Layer | null | undefined;
    act(() => {
      made = test.result.current.layers.createLayerFromTool(
        { args: test.result.current.tool.getToolArgs('text')! },
        command
      );
      replaced = test.result.current.layers.replaceLayerSource(
        layer.id,
        {
          ...(layer.source as object),
          kind: 'tool',
          args: { ...(layer.source as { args: object }).args, text: 'other' },
        } as never,
        command
      );
    });

    expect(made).toBeNull();
    expect(replaced).toBeNull();
    expect(test.processor).not.toHaveBeenCalled();
    expect(test.live().history).toBe(before.history);
    command.release();
  });
});

/**
 * The write that claims to be a command's own is believed only if it names the operation the Store's authority issued, and that one is
 * the current, ready one (PEMSG-11349). Anything else, a callback, an object shaped like an operation, a command that ended or that is
 * still waiting, is an ordinary write: refused while a command holds the page, before anything is built, closed or discarded.
 */
describe('a write that claims to be the command\u2019s own', () => {
  const impostors: Array<[string, () => unknown]> = [
    ['a callback', () => () => true],
    ['an object shaped like an operation', () => ({ admits: () => true, permit: () => true, isHeld: () => true })],
  ];

  it.each(impostors)(
    'is refused at the entry when it is %s, while another command holds the page, and builds nothing',
    (_name, make) => {
      const test = setup();
      const draft = test.result.current.tool.getToolArgs('text');
      const before = test.live();
      const command = takePage('undo');
      test.processor.mockClear();

      expect(flush(test, make() as OwnedSubmit)).toBeNull();

      expect(test.processor, 'nothing was built').not.toHaveBeenCalled();
      expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
      expect(test.overlayContext).not.toHaveBeenCalled();
      expect(test.live().history).toBe(before.history);
      command.release();
    }
  );

  it.each(impostors)(
    'is refused when it is %s even when no command holds the page: it is no command',
    (_name, make) => {
      const test = setup();
      const draft = test.result.current.tool.getToolArgs('text');
      test.processor.mockClear();

      expect(flush(test, make() as OwnedSubmit)).toBeNull();

      expect(test.processor).not.toHaveBeenCalled();
      expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    }
  );

  it('is refused by each of the two writers of a Text draft on their own, before they build anything', () => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    const draft = test.result.current.tool.getToolArgs('text')!;
    const command = takePage('undo');
    const lookalike = { admits: () => true, permit: () => true } as unknown as OwnedSubmit;
    test.processor.mockClear();

    let made: Layer | null | undefined;
    let replaced: Layer | null | undefined;
    act(() => {
      made = test.result.current.layers.createLayerFromTool({ args: draft }, lookalike);
      replaced = test.result.current.layers.replaceLayerSource(
        layer.id,
        {
          ...(layer.source as object),
          kind: 'tool',
          args: { ...(layer.source as { args: object }).args, text: 'other' },
        } as never,
        lookalike
      );
    });

    expect(made).toBeNull();
    expect(replaced).toBeNull();
    expect(test.processor, 'nothing was built').not.toHaveBeenCalled();
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    command.release();
  });

  it('is refused for a command that has ended, and for one that still waits for an earlier holder', () => {
    const test = setup();
    const draft = test.result.current.tool.getToolArgs('text');
    test.processor.mockClear();

    const ended = takeOwn(test.authority);
    ended.release();
    expect(flush(test, ended), 'ended').toBeNull();

    const earlier = openPhysicalScope().holdHeavy('background presentation', { optional: true });
    const waiting = takeOwn(test.authority);
    expect(waiting.pending()).toBe(true);
    expect(flush(test, waiting), 'waiting').toBeNull();

    expect(test.processor).not.toHaveBeenCalled();
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    waiting.release();
    earlier?.();
  });

  it.each(draftsThatWriteNothing)(
    'cannot close a draft that writes nothing when it is not the command\u2019s own, and neither can the dry run that keeps previews: %s',
    (_name, patch) => {
      const test = setup();
      const draft = test.publishDraft({ rect: { x1: 4, y1: 3, x2: 54, y2: 28 }, ...patch });
      const command = takePage('undo');
      test.overlayContext.mockClear();
      let committed: unknown = 'not asked';

      for (const request of [
        (): unknown => flush(test, (() => true) as unknown as OwnedSubmit),
        (): unknown => test.result.current.layers.commitDirtyTool(false, undefined, { preservePreviewState: true }),
      ]) {
        act(() => {
          committed = request();
        });
        expect(committed).toBeNull();
        expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
        expect(test.overlayContext).not.toHaveBeenCalled();
      }
      command.release();
    }
  );
});

/**
 * A flush is classified by the Store's receipt for the exact action it dispatched, not by whether its dispatch, its presentation request
 * or its cleanup returned (PEMSG-11350). A fault after the Store accepted the layer is said and not raised: the flush answers the layer and
 * consumes the draft once, so the next flush cannot write it a second time. A fault before the Store accepted it is the flush's error, the
 * draft stays, and the raster built for it is given back.
 */
const failing = (message: string) => () => {
  throw new Error(message);
};

describe('a Text flush that meets a fault', () => {
  const fail = failing;
  const afterAccept: Array<[string, (test: Setup) => void]> = [
    [
      'the dispatch throws after the Store accepted the layer',
      () => void (faults.afterDispatch = fail('listener failed')),
    ],
    [
      'the presentation request of the accepted layer throws',
      () => void (faults.presentation = fail('promotion failed')),
    ],
    [
      'the overlay cannot be cleared once the layer was accepted',
      (test) => void test.overlayContext.mockImplementation(fail('overlay lost')),
    ],
  ];

  it.each(afterAccept)('answers the accepted layer and consumes the draft once when %s', (_name, arm) => {
    const test = setup();
    const before = test.live();
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    arm(test);

    const committed = flush(test);

    expect(committed, 'the accepted layer is answered').not.toBeNull();
    expect(Object.keys(committed ?? {})).toHaveLength(1);
    expect(test.live().history).toHaveLength(before.history.length + 1);
    expect(test.result.current.tool.getToolArgs('text')?.rect, 'the draft was consumed').toBeNull();
    expect(said, 'and the fault was said').toHaveBeenCalled();
    expect(retired.canvases, 'the accepted raster is the layer\u2019s and is kept').not.toContain(
      test.build.rasters[0]
    );
    expectCachedTextIntact(test.build.rasters[0]!);

    faults.afterDispatch = faults.presentation = null;
    test.overlayContext.mockReset();
    test.processor.mockClear();
    flush(test);
    expect(test.live().history, 'a second flush writes nothing').toHaveLength(before.history.length + 1);
    expect(test.processor).not.toHaveBeenCalled();
  });

  it('does the same for the flush of the command that holds the page, which spends its permit once', () => {
    const test = setup();
    const before = test.live();
    const command = takeOwn(test.authority);
    const taken = vi.spyOn(test.authority, 'takePermit');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    faults.afterDispatch = fail('listener failed');

    const committed = flush(test, command);

    expect(committed).not.toBeNull();
    expect(test.live().history).toHaveLength(before.history.length + 1);
    expect(taken.mock.results.filter((result) => result.value === true)).toHaveLength(1);
    expect(test.result.current.tool.getToolArgs('text')?.rect).toBeNull();
    faults.afterDispatch = null;
    flush(test, command);
    expect(test.live().history).toHaveLength(before.history.length + 1);
    command.release();
  });

  it('keeps the draft and keeps the shared cached raster when the dispatch throws before the Store accepted it, and the retry writes once', () => {
    const test = setup();
    const draft = test.result.current.tool.getToolArgs('text');
    const before = test.live();
    faults.beforeDispatch = fail('before the receipt');

    expect(() => flush(test)).toThrow('before the receipt');

    expect(test.live().history).toBe(before.history);
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    expect(test.build.rasters).toHaveLength(1);
    expectCachedTextIntact(test.build.rasters[0]!);

    faults.beforeDispatch = null;
    expect(flush(test)).not.toBeNull();
    expect(test.build.rasters.at(-1)).toBe(test.build.rasters[0]);
    expectCachedTextIntact(test.build.rasters.at(-1)!);
    expect(test.live().history).toHaveLength(before.history.length + 1);
  });

  it('keeps a replaced Text source once the Store accepted it, whatever ran after, and preserves the shared cached raster when it did not', () => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    test.result.current.store.previewLayers.current[layer.id] = { layer } as never;
    const before = test.live();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    faults.afterDispatch = fail('listener failed');

    const committed = flush(test);

    expect(committed?.[layer.id], 'the flush answers the Store\u2019s accepted layer').toBe(
      test.live().layers[layer.id]
    );
    expect(
      test.result.current.store.previewLayers.current[layer.id],
      'the preview it consumed is dropped'
    ).toBeUndefined();
    expect(test.live().history).toHaveLength(before.history.length + 1);
    expect(test.live().history.at(-1)?.actionName).toBe(REPLACE_LAYER_SOURCE_ACTION);
    expect(test.live().layers[layer.id]?.source).not.toBe(before.layers[layer.id]?.source);
    expect(test.result.current.tool.getToolArgs('text')?.rect, 'the draft was consumed').toBeNull();
    expect(retired.canvases, 'the accepted replacement raster is the layer\u2019s and is kept').not.toContain(
      test.build.rasters.at(-1)
    );
    expectCachedTextIntact(test.build.rasters.at(-1)!);

    // The same layer is opened again with other text.
    test.publishDraft({
      text: 'Edited again',
      rect: { x1: 4, y1: 3, x2: 54, y2: 28 },
      editingLayerId: layer.id,
      placeholderUntouched: false,
    });
    const afterFirst = test.live();
    faults.afterDispatch = null;
    faults.beforeDispatch = fail('before the receipt');
    expect(() => flush(test)).toThrow('before the receipt');
    expect(test.live().history).toBe(afterFirst.history);
    expect(test.result.current.tool.getToolArgs('text')?.editingLayerId).toBe(layer.id);
    expectCachedTextIntact(test.build.rasters.at(-1)!);
  });

  it.each([
    ['the history entry cannot be built', () => void (building.item = failing('entry failed'))],
    ['the permit of the command cannot be given', () => void (building.permit = failing('permit failed'))],
  ])('keeps the shared replacement raster and the draft when %s before the dispatch', (_name, arm) => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    const command = takeOwn(test.authority);
    const before = test.live();
    const draft = test.result.current.tool.getToolArgs('text');
    building.planning = failing('planning failed');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    arm();

    expect(() => flush(test, command)).toThrow(/failed/);

    expect(test.live().history, 'nothing was written').toBe(before.history);
    expect(test.live().layers[layer.id]).toBe(before.layers[layer.id]);
    expect(test.result.current.tool.getToolArgs('text')).toBe(draft);
    expectCachedTextIntact(test.build.rasters.at(-1)!);
    command.release();
  });

  it('spends a replaced source once when only the overlay cleanup fails after the Store accepted it', () => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    const before = test.live();
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    test.overlayContext.mockImplementation(fail('overlay lost'));

    const committed = flush(test);

    expect(committed?.[layer.id]).toBe(test.live().layers[layer.id]);
    expect(test.live().history).toHaveLength(before.history.length + 1);
    expect(test.result.current.tool.getToolArgs('text')?.rect, 'the draft was consumed').toBeNull();
    expect(said).toHaveBeenCalled();
    test.overlayContext.mockReset();
    flush(test);
    expect(test.live().history, 'a second flush writes nothing').toHaveLength(before.history.length + 1);
  });

  it('spends an emptied edit once when a fault follows the Store accepting it', () => {
    const test = setup();
    const { layer } = editingAnAcceptedLayer(test);
    // The overlay empties an open edit through the live args, which is where a flush reads them from.
    test.result.current.store.currentArgs.current = {
      ...test.result.current.store.currentArgs.current,
      text: '',
      editingLayerId: layer.id,
    } as never;
    const before = test.live();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    faults.afterDispatch = fail('listener failed');

    const committed = flush(test);

    expect(committed?.[layer.id]).toBe(test.live().layers[layer.id]);
    expect(test.live().history).toHaveLength(before.history.length + 1);
    expect(test.live().history.at(-1)?.actionName).toBe(REPLACE_LAYER_SOURCE_ACTION);
    expect(test.result.current.tool.getToolArgs('text')?.rect, 'the draft was consumed').toBeNull();
    faults.afterDispatch = null;
    flush(test);
    expect(test.live().history, 'a second flush writes nothing').toHaveLength(before.history.length + 1);
  });

  it('clears the overlay of an accepted layer whose presentation request threw', () => {
    const test = setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    faults.presentation = fail('promotion failed');
    test.overlayContext.mockClear();

    expect(flush(test)).not.toBeNull();

    expect(test.overlayContext, 'the writer stopped before clearing it, so the flush does').toHaveBeenCalled();
  });
});

describe('a refused Text write and another layer on the same cached raster', () => {
  const create = (test: Setup) => {
    let made: Layer | null = null;
    act(() => {
      made = test.result.current.layers.createLayerFromTool({ args: test.result.current.tool.getToolArgs('text')! });
    });
    return made as Layer | null;
  };
  /** What the Text creator hands out for layer A is the canvas its cache keeps; A holds that same one. */
  const acceptedOnCache = (test: Setup) => {
    const layer = create(test);
    if (!layer) throw new Error('The first layer was not accepted');
    const shared = test.build.rasters.at(-1)!;
    expect(test.live().layers[layer.id]!.tmpCanvas).toBe(shared);
    return { layer, shared };
  };
  const refusals = [
    [
      'the Store refuses it after the build',
      (test: Setup) => {
        let held: { release(): void } | undefined;
        test.build.during = () => {
          held ??= takePage('undo') as unknown as { release(): void };
        };
        return () => {
          test.build.during = null;
          held?.release();
        };
      },
    ],
    [
      'the dispatch throws before the Store accepted it',
      () => {
        faults.beforeDispatch = failing('before the receipt');
        return () => {
          faults.beforeDispatch = null;
        };
      },
    ],
  ] as const;

  it.each(refusals)(
    'keeps the first layer’s pixels when a second one of the same key is turned down because %s',
    (_why, arm) => {
      const test = setup();
      const { layer, shared } = acceptedOnCache(test);
      const before = test.live();
      const disarm = arm(test);
      try {
        let second: Layer | null = null;
        try {
          second = create(test);
        } catch (error) {
          expect(error).toEqual(new Error('before the receipt'));
        }
        expect(second).toBeNull();
      } finally {
        disarm();
      }
      expect(test.build.rasters.at(-1), 'both writes asked for the same raster').toBe(shared);
      expect(test.live().history).toBe(before.history);
      expect(test.live().layers[layer.id]!.tmpCanvas).toBe(shared);
      expectCachedTextIntact(shared);

      expect(create(test)?.tmpCanvas, 'the next write is handed the same whole raster').toBe(shared);
      expectCachedTextIntact(shared);
    }
  );

  it.each(refusals)('keeps them when another layer’s source is replaced by the same text and %s', (_why, arm) => {
    const test = setup();
    const { layer, shared } = acceptedOnCache(test);
    const sameText = test.result.current.tool.getToolArgs('text')!;
    test.publishDraft({ text: 'Other text' });
    const other = create(test);
    if (!other) throw new Error('The second layer was not accepted');
    test.publishDraft({ text: (sameText as { text: string }).text, editingLayerId: other.id });
    const before = test.live();
    const disarm = arm(test);
    try {
      try {
        expect(flush(test)).toBeNull();
      } catch (error) {
        expect(error).toEqual(new Error('before the receipt'));
      }
    } finally {
      disarm();
    }
    expect(test.build.rasters.at(-1), 'the replacement asked for the first layer’s raster').toBe(shared);
    expect(test.live().history).toBe(before.history);
    expect(test.live().layers[other.id]).toBe(before.layers[other.id]);
    expect(test.live().layers[layer.id]!.tmpCanvas).toBe(shared);
    expectCachedTextIntact(shared);
  });
});
