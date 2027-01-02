/**
 * What Canvas Size, Image Size and a resolution change answer when the Store does not accept their edit, and what they leave
 * behind when a fault follows acceptance (PEWORK-2224). Both dialogs close on a success answer. The three commands answer
 * success after dispatching whether or not that action was accepted, and a fault after acceptance reaches the caller as if
 * nothing had been done, so the cases marked `it.fails` are the defect; the others are the behaviour a repair has to keep.
 * Mounted Store, real page scope and dialogs.
 */
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import CanvasSizeDialog from '../../components/CanvasSizeDialog/CanvasSizeDialog.tsx';
import ImageSizeDialog from '../../components/ImageSizeDialog/ImageSizeDialog.tsx';
import type { LayersRecord } from '../layer-types.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';

// Around the Store's dispatch of a size edit only, and only when a case arms it. `presented` counts the presentation
// requests made from the moment the size edit is dispatched.
const seam = vi.hoisted(() => ({
  beforeDispatch: null as null | (() => void),
  afterDispatch: null as null | (() => void),
  sizeDispatches: 0,
  presented: 0,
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
                if (seam.sizeDispatches > 0) seam.presented += 1;
                return store.promoteLayerPresentation(...args);
              }
            : Reflect.get(target, key, receiver),
      });
      const faulted: typeof dispatch = (action) => {
        const sizeEdit =
          action.type === 'COMMIT_DOCUMENT_EDIT' &&
          ['set-document-frame', 'set-document-resolution'].includes(
            String(action.payload.durableEntry?.operation.kind ?? '')
          );
        if (!sizeEdit) return dispatch(action);
        seam.sizeDispatches += 1;
        seam.beforeDispatch?.();
        // Whatever the Store's dispatch answers is passed on, so a repair that reads it still sees the real answer.
        const answered = dispatch(action);
        seam.afterDispatch?.();
        return answered;
      };
      return [seen, faulted] as ReturnType<typeof actual.useStore>;
    },
  };
});

const DOC = { width: 7, height: 5 };

function pattern(width: number, height: number, seed: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([seed + index, 255 - index, index * 3, index % 3 === 0 ? 128 : 255], index * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
}

function Providers({ children }: PropsWithChildren) {
  return <StoreProvider>{children}</StoreProvider>;
}

async function setup() {
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), history: useHistory() };
    },
    { wrapper: Providers }
  );
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: pattern(7, 5, 1), name: 'photo', size: { ...DOC }, isBedrock: true },
      true
    );
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({
      bitmap: pattern(5, 4, 100),
      name: 'offset',
      pos: { x: -3, y: 2, width: 5, height: 4 },
      isBedrock: false,
    });
  });
  seam.sizeDispatches = 0;
  seam.presented = 0;
  return result;
}
type Harness = Awaited<ReturnType<typeof setup>>;

function pixelsOf(layers: LayersRecord) {
  return Object.values(layers).map((layer) => {
    const pixels = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
    return [layer.id, layer.pos, pixels.width, pixels.height, ...pixels.data];
  });
}

/** The Store's own state: the rendered snapshot is not refreshed when a command throws. */
const live = (result: Harness) => result.current.store.getCurrentState();

/** What a user can tell about the document. */
function documentState(result: Harness) {
  const store = live(result);
  return {
    size: store.totalSize,
    frame: store.documentFrame,
    ppi: store.documentResolution ?? null,
    selections: store.selections,
    history: store.history.map(({ id }) => id),
    cursor: store.historyIndex,
    layers: pixelsOf(store.layers),
  };
}

type Command = {
  name: string;
  /** Runs the command and says whether it answered success. */
  run: (result: Harness) => boolean;
  /** What an accepted command leaves. */
  changed: (result: Harness) => void;
};
const COMMANDS: Command[] = [
  {
    name: 'Canvas Size',
    run: (result) => result.current.layers.applyCanvasSize({ width: 11, height: 9 }, 'center'),
    changed: (result) => expect(live(result).totalSize).toEqual({ width: 11, height: 9 }),
  },
  {
    name: 'Image Size',
    run: (result) => result.current.layers.applyImageSize({ width: 14, height: 10 }, 'nearest') === null,
    changed: (result) => expect(live(result).totalSize).toEqual({ width: 14, height: 10 }),
  },
  {
    name: 'a resolution change',
    run: (result) => result.current.layers.applyImageSize({ ...DOC }, 'nearest', 300) === null,
    changed: (result) => {
      expect(live(result).totalSize).toEqual(DOC);
      expect(live(result).documentResolution).toBe(300);
    },
  },
];

function run(result: Harness, command: Command) {
  let success: boolean | undefined;
  act(() => {
    success = command.run(result);
  });
  return success;
}

/** The page is taken just before the Store is asked, so the Store refuses that one write; the return gives it back. */
function refuseTheSizeEdit(): () => void {
  let release = () => {};
  seam.beforeDispatch = () => {
    seam.beforeDispatch = null;
    const taken = openPhysicalScope().holdOperation('undo');
    if (!('held' in taken)) throw new Error(`the page was refused: ${taken.refused}`);
    release = () => taken.held.release();
  };
  return () => act(() => release());
}

function faultAfterAcceptance() {
  seam.afterDispatch = () => {
    seam.afterDispatch = null;
    throw new Error('thrown after the Store accepted');
  };
}

/** Runs the command and lets that one fault through, whether or not the command passes it on. */
function runThroughFault(result: Harness, command: Command) {
  try {
    run(result, command);
  } catch (error) {
    expect(error).toEqual(new Error('thrown after the Store accepted'));
  }
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  seam.beforeDispatch = null;
  seam.afterDispatch = null;
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(COMMANDS)('$name: what the Store accepts or refuses', (command) => {
  it('records one entry that Undo and Redo take back and bring again', async () => {
    const result = await setup();
    const before = documentState(result);

    expect(run(result, command)).toBe(true);
    command.changed(result);
    const after = documentState(result);
    expect(after.history).toHaveLength(before.history.length + 1);
    expect(seam.sizeDispatches).toBe(1);

    await act(async () => {
      await result.current.history.undo();
    });
    const undone = documentState(result);
    expect([undone.size, undone.ppi, undone.layers]).toEqual([before.size, before.ppi, before.layers]);
    await act(async () => {
      await result.current.history.redo();
    });
    expect(documentState(result).layers).toEqual(after.layers);
    command.changed(result);
  });

  it('changes nothing when the Store refuses the write, and works on the next try', async () => {
    const result = await setup();
    const before = documentState(result);
    const release = refuseTheSizeEdit();

    run(result, command);
    expect(seam.sizeDispatches).toBe(1);
    expect(documentState(result)).toEqual(before);

    release();
    expect(run(result, command)).toBe(true);
    command.changed(result);
    expect(live(result).history).toHaveLength(before.history.length + 1);
  });

  it('keeps an accepted write, once, when a fault follows it', async () => {
    const result = await setup();
    const rows = live(result).history.length;
    faultAfterAcceptance();

    runThroughFault(result, command);

    command.changed(result);
    expect(live(result).history).toHaveLength(rows + 1);
    expect(seam.sizeDispatches).toBe(1);
  });

  it('changes nothing when the fault comes before the Store has the action', async () => {
    const result = await setup();
    const before = documentState(result);
    seam.beforeDispatch = () => {
      throw new Error('thrown before the Store');
    };

    // A repair may pass the fault on or answer that nothing was done; either way the document stays as it was.
    try {
      expect(run(result, command)).toBe(false);
    } catch (error) {
      expect(error).toEqual(new Error('thrown before the Store'));
    }
    expect(documentState(result)).toEqual(before);
  });
});

describe.each(COMMANDS)('open defects in $name (PEWORK-2224)', (command) => {
  it.fails('does not answer success for a write the Store refused', async () => {
    const result = await setup();
    refuseTheSizeEdit();

    expect(run(result, command)).toBe(false);
  });

  it.fails('answers success for an accepted write that faulted afterwards', async () => {
    const result = await setup();
    faultAfterAcceptance();

    expect(run(result, command)).toBe(true);
  });
});

describe('controls around the three commands', () => {
  it('answers success and records nothing for the sizes and resolution the document already has', async () => {
    const result = await setup();
    run(result, COMMANDS[2]);
    const before = documentState(result);

    act(() => {
      expect(result.current.layers.applyCanvasSize({ ...DOC }, 'center')).toBe(true);
    });
    act(() => {
      expect(result.current.layers.applyImageSize({ ...DOC }, 'nearest', 300)).toBeNull();
    });

    expect(documentState(result)).toEqual(before);
  });

  it('changes a resolution without touching a layer or asking for a presentation', async () => {
    const result = await setup();
    const { layers } = live(result);

    expect(run(result, COMMANDS[2])).toBe(true);

    expect(live(result).layers).toBe(layers);
    expect(seam.presented).toBe(0);
  });

  it('keeps the edit it committed first when the resize after it is refused', async () => {
    const result = await setup();
    const rows = live(result).history.length;
    const id = live(result).activeLayerId!;
    act(() => {
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' });
    });
    act(() => {
      result.current.layers.tempUpdateLayer({ id, toolArgs: { toolName: 'reposition', move: { x: 1, y: 1 } } });
    });
    refuseTheSizeEdit();

    run(result, COMMANDS[1]);

    expect(seam.sizeDispatches).toBe(1);
    expect(live(result).totalSize).toEqual(DOC);
    expect(live(result).history).toHaveLength(rows + 1);
    expect(live(result).layers[id].pos).toMatchObject({ x: 1, y: 1 });
  });
});

describe('presentation of layers the Store refused', () => {
  it.each(COMMANDS.filter(({ name }) => name !== 'Image Size'))('$name asks for none', async (command) => {
    const result = await setup();
    refuseTheSizeEdit();

    run(result, command);

    expect(seam.presented).toBe(0);
  });

  it.fails('open defect (PEWORK-2224): Image Size asks for none either', async () => {
    const result = await setup();
    refuseTheSizeEdit();

    run(result, COMMANDS[1]);

    expect(seam.presented).toBe(0);
  });
});

describe('the dialogs', () => {
  function canvasDialog(result: Harness) {
    const onClose = vi.fn();
    render(
      <CanvasSizeDialog
        currentSize={result.current.store.totalSize}
        layers={result.current.store.layers}
        onApply={(size, anchor) => result.current.layers.applyCanvasSize(size, anchor)}
        onClose={onClose}
      />
    );
    fireEvent.change(screen.getByTestId('canvas-size-width-input'), { target: { value: '11' } });
    return { onClose, submit: () => fireEvent.submit(screen.getByTestId('canvas-size-dialog-form')) };
  }

  function imageDialog(result: Harness) {
    const onClose = vi.fn();
    render(
      <ImageSizeDialog
        currentSize={result.current.store.totalSize}
        currentResolution={result.current.store.documentResolution ?? null}
        refusalFor={() => null}
        onApply={(size, method, ppi) => result.current.layers.applyImageSize(size, method, ppi)}
        onClose={onClose}
      />
    );
    fireEvent.change(screen.getByLabelText(/^width/i), { target: { value: '14' } });
    return { onClose, submit: () => fireEvent.submit(screen.getByTestId('image-size-dialog-form')) };
  }

  const DIALOGS = [
    { name: 'Canvas Size', open: canvasDialog },
    { name: 'Image Size', open: imageDialog },
  ];

  it.each(DIALOGS)('$name closes once its edit is accepted', async ({ open }) => {
    const result = await setup();
    const rows = result.current.store.history.length;
    const dialog = open(result);

    dialog.submit();

    expect(dialog.onClose).toHaveBeenCalledOnce();
    expect(result.current.store.history).toHaveLength(rows + 1);
  });

  it.fails.each(DIALOGS)('open defect (PEWORK-2224): $name stays open when its edit is refused', async ({ open }) => {
    const result = await setup();
    const dialog = open(result);
    refuseTheSizeEdit();

    dialog.submit();

    expect(seam.sizeDispatches).toBe(1);
    expect(dialog.onClose).not.toHaveBeenCalled();
  });
});
