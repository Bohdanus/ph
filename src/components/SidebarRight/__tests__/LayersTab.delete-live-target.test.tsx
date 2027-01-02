/**
 * Deleting a layer is authorised for the exact layer a row showed. Neither a confirmation nor an Alt-click or a drop on
 * the trash may remove whatever holds that id by now, and a request a render has shown to be stale does not come back
 * (PEWORK-2365).
 *
 * The stale schedules are made with one `act`: the real Store accepts the replacement, and the event reaches the control
 * that is still on screen.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { startTransition, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '@/__tests__/fixtures/canvas.ts';
import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { sameLayerExceptPresentation } from '@/contexts/layer-presentation.ts';
import type { Layer, LayersRecord } from '@/contexts/layer-types.ts';
import { StoreProvider, useStore } from '@/contexts/StoreContext.tsx';
import { useHistory } from '@/contexts/useHistory.ts';
import { useLayers } from '@/contexts/useLayer.ts';
import { useSelectionHistory } from '@/contexts/useSelectionHistory.ts';
import { resetDocumentGestures } from '@/hooks/document-gesture.ts';
import { defaultSettings } from '@/tools/settings.ts';
import {
  OPEN_DOCUMENT_ACTION,
  REMOVE_ACTION,
  RENAME_LAYER_ACTION,
  SET_LAYER_OPACITY_ACTION,
} from '@/util/constants.ts';
import { createCommittedRectangleSelection } from '@/util/selection.ts';
import LayersTab from '../LayersTab.tsx';

const tool = vi.hoisted(() => ({ args: {} as Record<string, unknown> }));
vi.mock('@/contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({
    toolArgs: tool.args,
    getToolArgs: () => tool.args,
    setToolArgs: () => undefined,
    requestTextEditFocus: () => undefined,
  }),
}));

const removal = vi.hoisted(() => vi.fn());
vi.mock('@/contexts/useLayer.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/contexts/useLayer.ts')>();
  return {
    ...real,
    useLayers: () => {
      const layers = real.useLayers();
      return {
        ...layers,
        removeLayer: (...args: Parameters<typeof layers.removeLayer>) => {
          removal(...args);
          return layers.removeLayer(...args);
        },
      };
    },
  };
});

/** A write the Store has accepted and React has not drawn: while it is set, only `getCurrentState` answers with it. */
const hold = vi.hoisted(() => ({ ahead: null as unknown }));
vi.mock('@/contexts/StoreContext.tsx', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/contexts/StoreContext.tsx')>();
  const ahead = () => hold.ahead as ReturnType<ReturnType<typeof real.useStore>[0]['getCurrentState']>;
  return {
    ...real,
    useStore: () => {
      const [state, dispatch] = real.useStore();
      return [hold.ahead ? { ...state, getCurrentState: ahead } : state, dispatch] as const;
    },
  };
});

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };

let editor: {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  history: ReturnType<typeof useHistory>;
  layers: ReturnType<typeof useLayers>;
  selection: ReturnType<typeof useSelectionHistory>;
};
function Harness() {
  const [store, dispatch] = useStore();
  const history = useHistory();
  const layers = useLayers();
  const selection = useSelectionHistory();
  useEffect(() => {
    editor = { store, dispatch, history, layers, selection };
  });
  return <LayersTab />;
}

const live = () => editor.store.getCurrentState();

const layer = (id: string, order: number, color: string): Layer => ({
  ...createMockLayer({ id, name: id, order, isBedrock: false, pos: frame }),
  bitmap: createMockImageBitmap(size.width, size.height),
  source: { kind: 'blank', color, opacity: 1, isBedrock: false, pos: frame },
});

function load(documentId: string, layers: LayersRecord) {
  editor.dispatch({
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId,
      history: [
        { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
      ],
      historyIndex: 0,
      updates: { layers, activeLayerId: 'a', hasImage: true, totalSize: size, documentFrame: frame, fileName: 'a.png' },
    },
  });
}

let view: ReturnType<typeof render>;
function open() {
  view = render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  act(() => load('doc-delete', { a: layer('a', 1, '#ff0000'), b: layer('b', 0, '#0000ff') }));
}

const replaceLayers = (layers: LayersRecord) => editor.dispatch({ type: 'SET_LAYERS', payload: layers });
/** Another object under the id `a`, in the same document and revision. */
const replaceA = () => replaceLayers({ ...live().layers, a: layer('a', 1, '#00ff00') });

const trash = () => screen.getByTestId('layers-delete-active-button');
const dialog = () => screen.queryByTestId('confirm-dialog');
const confirmButton = () => screen.getByTestId('confirm-dialog-confirm-button');
const row = (name: string) =>
  screen
    .getByText(name, { selector: '[data-testid="layer-name"]' })
    .closest('li')!
    .querySelector<HTMLElement>('[data-testid="layer-row-content"]')!;
const transfer = () => ({ setData: vi.fn(), setDragImage: vi.fn(), effectAllowed: '', dropEffect: '' });

/** Starts each direct removal of `a`, and returns what finishes it. */
const DIRECT = [
  ['an Alt-click on the trash', (_: HTMLElement) => () => fireEvent.click(trash(), { altKey: true })],
  [
    'a drop on the trash',
    (source: HTMLElement) => {
      const dataTransfer = transfer();
      fireEvent.dragStart(source, { dataTransfer });
      fireEvent.dragOver(trash(), { dataTransfer });
      return () => fireEvent.drop(trash(), { dataTransfer });
    },
  ],
  [
    'a pen drag to the trash',
    (node: HTMLElement) => {
      Object.assign(node, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => trash() });
      const pen = { pointerType: 'pen', pointerId: 3 };
      fireEvent.pointerDown(node, { ...pen, clientX: 0, clientY: 0 });
      fireEvent.pointerMove(node, { ...pen, clientX: 40, clientY: 40 });
      return () => fireEvent.pointerUp(node, { ...pen, clientX: 40, clientY: 40 });
    },
  ],
] as const;

/** Runs `use` after `makeStale` and before React renders, and proves that nothing was removed or recorded. */
function useStale(makeStale: () => void, use: () => void) {
  act(() => {
    makeStale();
    const before = live();
    const bitmaps = Object.values(before.layers).map((entry) => entry.bitmap);
    use();
    expect(removal).not.toHaveBeenCalled();
    expect(live().layers).toBe(before.layers);
    expect(live().history).toBe(before.history);
    expect(live().hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(Object.values(live().layers).map((entry) => entry.bitmap)).toEqual(bitmaps);
    bitmaps.forEach((bitmap) => expect((bitmap as ImageBitmap).close).not.toHaveBeenCalled());
  });
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  tool.args = { toolName: 'move' };
});

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  Reflect.deleteProperty(document, 'elementFromPoint');
  removal.mockReset();
  hold.ahead = null;
  vi.restoreAllMocks();
});

describe('a control that is older than the accepted layer', () => {
  it('does not remove the replacement when the old prompt is confirmed', () => {
    open();
    fireEvent.click(trash());
    const confirm = confirmButton();
    useStale(replaceA, () => fireEvent.click(confirm));
    expect(dialog()).toBeNull();
  });

  it.each(DIRECT)('removes nothing on %s', (_, start) => {
    open();
    const finish = start(row('a'));
    useStale(replaceA, finish);
  });

  it('asks nothing on a plain click on the trash', () => {
    open();
    useStale(replaceA, () => fireEvent.click(trash()));
    expect(dialog()).toBeNull();
  });
});

describe('a prompt that a render shows to be stale', () => {
  it('does not come back when the original layer object is restored', () => {
    open();
    const original = live().layers;
    fireEvent.click(trash());
    act(() => replaceA());
    expect(dialog()).toBeNull();
    act(() => replaceLayers(original));
    expect(live().layers.a).toBe(original.a);
    expect(dialog()).toBeNull();
    expect(removal).not.toHaveBeenCalled();
  });

  it('is dropped when the document is replaced under the same id and the same layer objects', () => {
    open();
    const layers = live().layers;
    const revision = live().documentRevision;
    fireEvent.click(trash());
    act(() => load('doc-delete', layers));
    expect(live().documentRevision).not.toBe(revision);
    expect(live().layers.a).toBe(layers.a);
    expect(dialog()).toBeNull();
  });

  it('is dropped when the layer is locked', () => {
    open();
    const original = live().layers;
    fireEvent.click(trash());
    act(() => replaceLayers({ ...original, a: { ...original.a!, locked: true } }));
    expect(dialog()).toBeNull();
    act(() => replaceLayers(original));
    expect(dialog()).toBeNull();
  });

  it('is dropped when the text of the layer starts being edited', () => {
    open();
    fireEvent.click(trash());
    tool.args = { toolName: 'text', rect: { x1: 0, y1: 0, x2: 80, y2: 60 }, editingLayerId: 'a' };
    view.rerender(
      <StoreProvider>
        <Harness />
      </StoreProvider>
    );
    expect(dialog()).toBeNull();
    tool.args = { toolName: 'move' };
    view.rerender(
      <StoreProvider>
        <Harness />
      </StoreProvider>
    );
    expect(dialog()).toBeNull();
    expect(removal).not.toHaveBeenCalled();
  });
});

/**
 * What the app does after a stroke: the layer holds a canvas, which is then promoted to a bitmap. The reducer builds the
 * promoted layer once for the accepted state and again for the rendered one, so a row never shows the accepted object.
 */
function paintAndPromote() {
  const canvas = document.createElement('canvas');
  act(() => replaceLayers({ ...live().layers, a: { ...live().layers.a!, bitmap: null, tmpCanvas: canvas } }));
  act(() =>
    editor.dispatch({
      type: 'PROMOTE_LAYER_PRESENTATIONS',
      payload: { promotions: [{ layerId: 'a', canvas, bitmap: createMockImageBitmap(size.width, size.height) }] },
    })
  );
  expect(editor.store.layers.a?.tmpCanvas).toBeNull();
  expect(editor.store.layers.a).not.toBe(live().layers.a);
}

/** Arrange > Send Backward: the reducer copies every layer once per run, so no row shows the accepted object. */
function sendBackward() {
  const entries = live().history.length;
  fireEvent.click(screen.getByTestId('layers-arrange-send-backward'));
  expect(live().history).toHaveLength(entries + 1);
  expect(editor.store.layers.a).not.toBe(live().layers.a);
}

const STROKE = {
  ...defaultSettings.brush,
  toolName: 'brush',
  points: [
    { x: 5, y: 5 },
    { x: 30, y: 30 },
  ],
} as never;

/**
 * Accepted writes of `a`, each rendered afterwards. The Store computes the state it accepts apart from the state React
 * renders, so the object a row then shows need not be the one the Store holds.
 */
const WRITES = [
  ['a rename', () => editor.layers.updateLayer('a', { name: 'renamed' }, RENAME_LAYER_ACTION)],
  ['an opacity change', () => editor.layers.updateLayer('a', { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION)],
  ['a stroke', () => void editor.layers.updateLayerByTool({ id: 'a', toolArgs: STROKE })],
] as const;

/** Each write through a real writer is one History entry; the promotion adds none. */
const WRITTEN = [
  ...WRITES.map(
    ([name, write]) =>
      [
        name,
        () => {
          const entries = live().history.length;
          act(() => write());
          expect(live().history).toHaveLength(entries + 1);
        },
      ] as const
  ),
  ['a promotion of painted pixels', paintAndPromote] as const,
  ['a reorder', sendBackward] as const,
];

describe.each(WRITTEN)('a layer after %s', (_, write) => {
  const written = () => {
    open();
    write();
  };
  const first = () => screen.getAllByTestId('layer-row').find((item) => item.dataset.layerId === 'a')!;

  it('is removed by a confirmed prompt', () => {
    written();
    fireEvent.click(trash());
    expect(dialog()).not.toBeNull();
    fireEvent.click(confirmButton());
    expect(Object.keys(live().layers)).toEqual(['b']);
  });

  it.each(DIRECT)('is removed by %s', (__, start) => {
    written();
    const finish = start(first().querySelector<HTMLElement>('[data-testid="layer-row-content"]')!);
    act(() => void finish());
    expect(Object.keys(live().layers)).toEqual(['b']);
  });

  it('still refuses a replacement accepted before React renders', () => {
    written();
    fireEvent.click(trash());
    const confirm = confirmButton();
    useStale(replaceA, () => fireEvent.click(confirm));
  });
});

describe('a promotion accepted before React renders', () => {
  it('is refused by the old prompt, which the render then drops', () => {
    open();
    const canvas = document.createElement('canvas');
    act(() => replaceLayers({ ...live().layers, a: { ...live().layers.a!, bitmap: null, tmpCanvas: canvas } }));
    fireEvent.click(trash());
    const confirm = confirmButton();
    useStale(
      () =>
        editor.dispatch({
          type: 'PROMOTE_LAYER_PRESENTATIONS',
          payload: { promotions: [{ layerId: 'a', canvas, bitmap: createMockImageBitmap(1, 1) }] },
        }),
      () => fireEvent.click(confirm)
    );
    expect(dialog()).toBeNull();
  });
});

describe('a render that was computed before a later write', () => {
  it('asks and removes nothing for the row it drew', () => {
    open();
    const drawn = live();
    hold.ahead = { ...drawn, layers: { ...drawn.layers, a: layer('a', 1, '#00ff00') } };
    // Draws `b` anew and the old `a`, while the Store already answers with another `a`.
    act(() => replaceLayers({ ...drawn.layers, b: { ...drawn.layers.b!, opacity: 0.5 } }));
    fireEvent.click(trash());
    expect(dialog()).toBeNull();
    fireEvent.click(trash(), { altKey: true });
    expect(removal).not.toHaveBeenCalled();
  });
});

/**
 * Makes a write that React renders later than a redraw made after it, runs `between` inside that gap, then lets React
 * catch up. The write goes in a transition: React batches a write of default priority with a later click's render, and the
 * app has no transition of its own, so this stands for any way the rows could be drawn without an accepted write. The
 * redraw is a click on Send Backward unless another is given: React replays it on the state it had drawn, and the panel
 * reads the Store anew. No `act`, which would flush both renders at once.
 */
async function redrawWithout(
  write: () => void,
  between: () => void,
  redraw = () => screen.getByTestId('layers-arrange-send-backward').click()
) {
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    startTransition(write);
    redraw();
    await Promise.resolve();
    between();
    await vi.waitFor(() => {
      expect(editor.store.history).toHaveLength(live().history.length);
      expect(editor.store.layers.a?.tmpCanvas).toBe(live().layers.a?.tmpCanvas);
    });
  } finally {
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

/** `fireEvent` would flush the pending render first. */
const altClickTrashNow = () => trash().dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));

describe('rows drawn without a write the Store has accepted', () => {
  it('keeps a stroke that the row does not show, until the row does', async () => {
    open();
    // The first stroke makes `a` a raster layer, on which a later stroke changes nothing but the pixels.
    act(() => void editor.layers.updateLayerByTool({ id: 'a', toolArgs: STROKE }));
    const { a } = live().layers;
    const writers = editor.layers;
    let stroked: Layer | undefined;
    await redrawWithout(
      () => {
        void writers.updateLayerByTool({ id: 'a', toolArgs: STROKE });
        stroked = live().layers.a;
      },
      () => {
        // The redraw is on screen, the stroke is not, and only the pixels tell the two layers apart.
        expect(live().history).toHaveLength(editor.store.history.length + 1);
        expect(editor.store.layers.a?.order).not.toBe(a!.order);
        expect(stroked).not.toBe(a);
        expect(sameLayerExceptPresentation(a, stroked)).toBe(true);
        const accepted = live().layers;
        altClickTrashNow();
        expect(removal).not.toHaveBeenCalled();
        expect(live().layers).toBe(accepted);
      }
    );
    fireEvent.click(trash(), { altKey: true });
    expect(removal).toHaveBeenCalledExactlyOnceWith('a');
    expect(Object.keys(live().layers)).toEqual(['b']);
  });

  it('removes the layer when only its presentation cache is ahead of the row', async () => {
    open();
    const canvas = document.createElement('canvas');
    act(() => replaceLayers({ ...live().layers, a: { ...live().layers.a!, bitmap: null, tmpCanvas: canvas } }));
    const { dispatch } = editor;
    await redrawWithout(
      () =>
        dispatch({
          type: 'PROMOTE_LAYER_PRESENTATIONS',
          payload: { promotions: [{ layerId: 'a', canvas, bitmap: createMockImageBitmap(1, 1) }] },
        }),
      () => {
        expect(editor.store.layers.a?.tmpCanvas).toBe(canvas);
        expect(live().layers.a?.tmpCanvas).toBeNull();
        altClickTrashNow();
        expect(removal).toHaveBeenCalledExactlyOnceWith('a');
        expect(Object.keys(live().layers)).toEqual(['b']);
      }
    );
  });

  it('does not stay refused once a left out History entry that changes no layer is drawn', async () => {
    open();
    const selection = createCommittedRectangleSelection({
      id: 's',
      rect: { x1: 1, y1: 1, x2: 5, y2: 5 },
      imageSize: size,
    })!;
    const { commitSelection } = editor.selection;
    const redrawn = { ...live().layers, b: { ...live().layers.b!, opacity: 0.5 } };
    await redrawWithout(
      () => void commitSelection(selection, 'create'),
      () => {
        expect(editor.store.history).toHaveLength(1);
        expect(editor.store.layers).toBe(redrawn);
        altClickTrashNow();
        expect(removal).not.toHaveBeenCalled();
      },
      () => flushSync(() => replaceLayers(redrawn))
    );
    // Drawing the entry leaves the very same layers, so only the History position says that the panel has caught up.
    expect(editor.store.history).toHaveLength(2);
    expect(editor.store.layers).toBe(redrawn);
    fireEvent.click(trash(), { altKey: true });
    expect(removal).toHaveBeenCalledExactlyOnceWith('a');
  });
});

describe('a control that shows the accepted layer', () => {
  it('removes exactly that layer on confirmation, as one History entry that Undo reverses', async () => {
    open();
    const { a } = live().layers;
    const entries = live().history.length;
    fireEvent.click(trash());
    fireEvent.click(confirmButton());
    expect(removal).toHaveBeenCalledExactlyOnceWith('a');
    expect(Object.keys(live().layers)).toEqual(['b']);
    expect(live().history).toHaveLength(entries + 1);
    expect(live().history.at(-1)).toMatchObject({ actionName: REMOVE_ACTION, layerId: 'a' });

    await act(async () => {
      await editor.history.undo();
    });
    expect(Object.keys(live().layers).sort()).toEqual(['a', 'b']);
    expect(live().layers.a).toMatchObject({ name: a!.name, order: a!.order, source: a!.source, pos: a!.pos });
  });

  it('removes the layer after Undo and Redo have moved the History position', async () => {
    open();
    act(() => void editor.layers.updateLayer('a', { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION));
    for (const step of ['undo', 'redo'] as const) {
      await act(async () => {
        await editor.history[step]();
      });
      fireEvent.click(trash());
      expect(dialog()).not.toBeNull();
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    }
    fireEvent.click(trash(), { altKey: true });
    expect(removal).toHaveBeenCalledExactlyOnceWith('a');
    expect(Object.keys(live().layers)).toEqual(['b']);
  });

  it.each(DIRECT)('removes it on %s', (_, start) => {
    open();
    const finish = start(row('a'));
    act(() => void finish());
    expect(removal).toHaveBeenCalledExactlyOnceWith('a');
    expect(Object.keys(live().layers)).toEqual(['b']);
    expect(dialog()).toBeNull();
  });

  it('removes the replacement when it is asked for again from the row that shows it', () => {
    open();
    fireEvent.click(trash());
    act(() => replaceA());
    fireEvent.click(trash());
    fireEvent.click(confirmButton());
    expect(removal).toHaveBeenCalledExactlyOnceWith('a');
    expect(Object.keys(live().layers)).toEqual(['b']);
  });

  it('keeps the layer and returns focus to the trash button on Cancel', () => {
    open();
    trash().focus();
    fireEvent.click(trash());
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    expect(dialog()).toBeNull();
    expect(removal).not.toHaveBeenCalled();
    expect(Object.keys(live().layers).sort()).toEqual(['a', 'b']);
    expect(document.activeElement).toBe(trash());
  });
});
