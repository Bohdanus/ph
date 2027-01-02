/**
 * A delete confirmation and an opacity draft of the touch layer drawer are about the layer object they were made on: the
 * drawer drops both when that object changes (PEWORK-2363). It drops them at its next render, so a confirm or a release
 * that reaches the rendered control first still finds the old object equal to itself, and `removeLayer` and `updateLayer`
 * then resolve the id against the accepted layers: the newer layer is deleted, or takes the obsolete opacity.
 *
 * Mounted drawer, Store, tool provider and hooks; nothing is mocked. A stale schedule is one `act`: the real Store accepts
 * a rename, another opacity edit, a visibility toggle, a brush stroke or a change in History, and the event reaches the control that is
 * still on screen. The drawer may also render again from the older state before it renders what was accepted.
 * A kept handler is the other schedule: the handler of an earlier render called after the next one, which no DOM event can
 * do. Only a change to the layer itself makes an event stale: an edit of another layer must not get it refused, and neither
 * must a republish of the layer's raster cache. A brush stroke on a rasterized layer changes nothing but that raster, so
 * what tells it from a republish is that History records it.
 *
 * The Store computes the state it has accepted apart from the one React renders. A layer that a reducer rebuilds, as a
 * reorder or a cache promotion does, is then equal on both sides and never the same object, so a check by identity can only
 * compare an accepted layer with an accepted one.
 *
 * The `it.fails` cases state what the drawer does not do yet: they pass while the defect is there and fail once it is
 * fixed, and the change that fixes it turns them into ordinary cases. The other cases are the controls.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Profiler, startTransition, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { MobileLayersDrawer } from '@/components/Mobile/MobileLayersDrawer.tsx';
import { sameLayerExceptPresentation } from '@/contexts/layer-presentation.ts';
import type { Layer, LayersRecord } from '@/contexts/layer-types.ts';
import { StoreProvider, useStore } from '@/contexts/StoreContext.tsx';
import { CurrentToolProvider } from '@/contexts/useCurrentTool.tsx';
import { useHistory } from '@/contexts/useHistory.ts';
import { useLayers } from '@/contexts/useLayer.ts';
import { resetDocumentGestures } from '@/hooks/document-gesture.ts';
import { defaultSettings } from '@/tools/settings.ts';
import {
  LOCK_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  REMOVE_ACTION,
  RENAME_LAYER_ACTION,
  SET_LAYER_OPACITY_ACTION,
} from '@/util/constants.ts';

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };
const rect = { x1: 0, y1: 0, x2: 80, y2: 60 };

let editor: {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  /** Renders the drawer's parent again, urgently. */
  redraw: () => void;
};
/** How many times React has committed the drawer. */
let commits = 0;
const countCommit = () => {
  commits += 1;
};
const close = () => undefined;

function Harness() {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const [, setDraws] = useState(0);
  useEffect(() => {
    editor = { store, dispatch, layers, history, redraw: () => flushSync(() => setDraws((n) => n + 1)) };
  });
  return (
    <Profiler id="drawer" onRender={countCommit}>
      <MobileLayersDrawer isOpen onClose={close} />
    </Profiler>
  );
}

const live = () => editor.store.getCurrentState();

const shape = (id: string, order: number, color: string) =>
  ({
    ...createMockLayer({ id, name: id, order, pos: frame }),
    source: { kind: 'tool' as const, args: { ...defaultSettings.shape, toolName: 'shape', color, rect } as never },
  }) as unknown as Layer;

const twoShapes = (): LayersRecord => ({ a: shape('a', 0, '#ff0000'), b: shape('b', 1, '#0000ff') });

/** `cache` is a raster of `b` that a promotion can replace. */
function load(documentId: string, cache?: HTMLCanvasElement) {
  const layers = twoShapes();
  if (cache) layers.b!.tmpCanvas = cache;
  editor.dispatch({
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId,
      history: [
        {
          id: `${documentId}-open`,
          actionName: OPEN_DOCUMENT_ACTION,
          layerId: 'a',
          documentSource: { layers, size, frame },
        },
      ],
      historyIndex: 0,
      updates: {
        layers,
        activeLayerId: 'b',
        hasImage: true,
        totalSize: size,
        documentFrame: frame,
        fileName: 'a.png',
      },
    },
  });
}

function open(cache?: HTMLCanvasElement) {
  render(
    <StoreProvider>
      <CurrentToolProvider>
        <Harness />
      </CurrentToolProvider>
    </StoreProvider>
  );
  act(() => load('doc-first', cache));
}

/** The slider of the row of a layer, by the name the Store holds now. A rename keeps the node. */
const slider = (id = 'b') => screen.getByRole('slider', { name: `Opacity for ${live().layers[id]!.name}` });
const deleteButton = () => screen.getByRole('button', { name: 'Delete active layer' });
const confirmButton = () => screen.getByTestId('confirm-dialog-confirm-button');
const draw = (node: HTMLElement, percent: number) => fireEvent.change(node, { target: { value: String(percent) } });

/**
 * Each makes a request or a draft and returns the event that finishes it, on the control then rendered. The layer is `b` unless
 * named; the delete control is the active layer's.
 */
const TERMINALS = [
  [
    'the delete confirmation',
    REMOVE_ACTION,
    (_id?: string) => {
      fireEvent.click(deleteButton());
      const node = confirmButton();
      return () => fireEvent.click(node);
    },
  ],
  [
    'the pointer release of an opacity draft',
    SET_LAYER_OPACITY_ACTION,
    (id?: string) => {
      const node = slider(id);
      fireEvent.pointerDown(node, { pointerId: 1 });
      draw(node, 40);
      return () => fireEvent.pointerUp(node, { pointerId: 1 });
    },
  ],
  [
    'the key release of an opacity draft',
    SET_LAYER_OPACITY_ACTION,
    (id?: string) => {
      const node = slider(id);
      draw(node, 40);
      return () => fireEvent.keyUp(node, { key: 'ArrowLeft' });
    },
  ],
  [
    'the blur of an opacity draft',
    SET_LAYER_OPACITY_ACTION,
    (id?: string) => {
      const node = slider(id);
      draw(node, 40);
      return () => fireEvent.blur(node);
    },
  ],
] as const;

/** One brush stroke on `b`, which rasterizes the layer on the first. */
const brush = (y: number) =>
  editor.layers.updateLayerByTool({
    id: 'b',
    toolArgs: {
      ...defaultSettings.draw,
      points: [
        { x: 5, y },
        { x: 60, y },
      ],
    },
  });

/** A stroke that is over: accepted, its cache promoted and drawn. */
const stroke = (y: number) => async () => {
  const before = editor.store.layers.b!.bitmap;
  await act(async () => {
    expect(await brush(y)).toBe(true);
  });
  await waitFor(() => {
    expect(editor.store.layers.b!.bitmap).not.toBe(before);
    expect(editor.store.layers.b!.tmpCanvas).toBeNull();
  });
};

const edit = (patch: Partial<Layer>, actionName: Parameters<typeof editor.layers.updateLayer>[2]) => () =>
  act(() => editor.layers.updateLayer('b', patch, actionName));

/**
 * Accepted changes of the same document that put another object under the id `b`: the name, what to do first, the change, and
 * whether the raster cache fields are all it touches.
 */
const SCHEDULES = [
  ['a rename of the layer', [], () => editor.layers.updateLayer('b', { name: 'renamed' }, RENAME_LAYER_ACTION), false],
  [
    'another opacity edit of the layer',
    [],
    () => editor.layers.updateLayer('b', { opacity: 0.8 }, SET_LAYER_OPACITY_ACTION),
    false,
  ],
  [
    'a visibility toggle of the layer, which keeps its name and opacity',
    [],
    () => editor.layers.toggleVisibility('b'),
    false,
  ],
  [
    'an undo of an earlier edit of the layer',
    [edit({ opacity: 0.6 }, SET_LAYER_OPACITY_ACTION)],
    () => editor.history.undo(),
    false,
  ],
  ['a second brush stroke on the rasterized layer', [stroke(10)], () => brush(30), true],
  ['an undo of the second brush stroke', [stroke(10), stroke(30)], () => editor.history.undo(), true],
  [
    'hiding the first brush stroke in History, which leaves the cursor and its entry where they are',
    [stroke(10), stroke(30)],
    () => editor.history.toggleDisabled(editor.store.history[1]!.id),
    true,
  ],
] as const;

const arrange = async (steps: readonly (() => unknown)[]) => {
  for (const step of steps) await step();
};

const snapshot = () => {
  const state = live();
  return {
    documentId: state.documentId,
    documentRevision: state.documentRevision,
    layers: state.layers,
    deletedLayers: state.deletedLayers,
    activeLayerId: state.activeLayerId,
    history: state.history,
    historyIndex: state.historyIndex,
    hasUnsavedChanges: state.hasUnsavedChanges,
  };
};

/**
 * Has the Store accept something and sends the event before the drawer renders it. A preview of `b` stands by, to show that
 * an event that is refused takes nothing else with it.
 */
async function fireAfter(accept: () => unknown, fire: () => void, renderOlder?: () => void) {
  let seen!: {
    before: ReturnType<typeof snapshot>;
    after: ReturnType<typeof snapshot>;
    keptPreview: boolean;
  };
  await act(async () => {
    const was = live().layers.b!;
    let accepted: unknown;
    // A transition is left out of the urgent render that an event on the drawer asks for.
    if (renderOlder) startTransition(() => void (accepted = accept()));
    else accepted = accept();
    renderOlder?.();
    const before = snapshot();
    const preview = { layer: live().layers.b ?? was };
    live().previewLayers.current.b = preview;
    fire();
    seen = { before, after: snapshot(), keptPreview: live().previewLayers.current.b === preview };
    delete live().previewLayers.current.b;
    await accepted;
  });
  return seen;
}

function expectRefused({ before, after, keptPreview }: Awaited<ReturnType<typeof fireAfter>>) {
  for (const key of Object.keys(before) as (keyof typeof before)[]) expect(after[key], key).toBe(before[key]);
  expect(keptPreview).toBe(true);
}

/** The request or draft made now, on what is rendered now, is accepted as exactly one titled step. */
function expectTakenOnce(actionName: string, arm: () => () => void, id = 'b') {
  const { history, historyIndex } = live();
  const other = live().layers.a;
  act(arm());
  expect(live().historyIndex).toBe(historyIndex + 1);
  expect(live().history).toHaveLength(historyIndex + 2);
  expect(live().history.slice(0, historyIndex + 1)).toEqual(history.slice(0, historyIndex + 1));
  expect(live().history.at(-1)).toMatchObject({ layerId: id, actionName });
  if (actionName === REMOVE_ACTION) expect(live().layers[id]).toBeUndefined();
  else expect(live().layers[id]!.opacity).toBe(0.4);
  expect(live().layers.a).toBe(other);
  expect(screen.queryByTestId('confirm-dialog')).toBeNull();
}

/** The props React last rendered onto a node: what keeps a handler of that render. */
const reactProps = (node: HTMLElement) => {
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps'));
  if (!key) throw new Error('no React props on the node');
  return (node as unknown as Record<string, Record<string, (event: unknown) => void>>)[key]!;
};

afterEach(() => {
  cleanup();
  resetDocumentGestures();
});

/** Renders the drawer again before it has what a transition holds: an urgent render leaves the transition out. */
function renderAgain() {
  const before = commits;
  editor.redraw();
  expect(commits).toBeGreaterThan(before);
}

describe.each(SCHEDULES)('after %s was accepted and before the drawer renders it', (_, prepare, accept, rasterOnly) => {
  it('the controls on screen are about a layer the Store no longer holds, in the same document', async () => {
    open();
    await arrange(prepare);
    const was = live().layers.b!;
    const { documentId, documentRevision } = live();
    const node = slider();
    const shown = () => [node.getAttribute('aria-label'), node.getAttribute('aria-valuetext')];
    draw(node, 40);
    const rendered = shown();
    await act(async () => {
      const accepted = accept();
      expect(live().layers.b).toBeDefined();
      expect(live().layers.b).not.toBe(was);
      expect(sameLayerExceptPresentation(was, live().layers.b)).toBe(rasterOnly);
      expect(live().documentId).toBe(documentId);
      expect(live().documentRevision).toBe(documentRevision);
      expect(shown()).toEqual(rendered);
      await accepted;
    });
    expect(shown()).not.toEqual(rendered);
  });

  describe.each(TERMINALS)('%s', (__, actionName, arm) => {
    it.fails('is refused, and one made again on the newer layer is taken', async () => {
      open();
      await arrange(prepare);
      expectRefused(await fireAfter(accept, arm()));
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expectTakenOnce(actionName, arm);
    });

    it.fails('is refused after the drawer has rendered the older state again', async () => {
      open();
      await arrange(prepare);
      const fire = arm();
      expectRefused(await fireAfter(accept, fire, renderAgain));
    });
  });

  it('the drawer can render again from the older state', async () => {
    open();
    await arrange(prepare);
    const node = slider();
    const label = node.getAttribute('aria-label');
    draw(node, 40);
    await act(async () => {
      let accepted: unknown;
      startTransition(() => void (accepted = accept()));
      renderAgain();
      expect(node).toHaveAttribute('aria-label', label);
      expect(node).toHaveAttribute('aria-valuetext', '40%');
      await accepted;
    });
    expect(node).not.toHaveAttribute('aria-valuetext', '40%');
  });

  it.fails('a press after the drawer has rendered the older state again captures no pointer', async () => {
    open();
    await arrange(prepare);
    const node = slider();
    const capture = vi.fn();
    Object.defineProperty(node, 'setPointerCapture', { configurable: true, value: capture });
    expectRefused(await fireAfter(accept, () => fireEvent.pointerDown(node, { pointerId: 1 }), renderAgain));
    expect(capture).not.toHaveBeenCalled();
  });

  it.fails('a press on the slider on screen captures no pointer, and a press after the render does', async () => {
    open();
    await arrange(prepare);
    const node = slider();
    const capture = vi.fn();
    Object.defineProperty(node, 'setPointerCapture', { configurable: true, value: capture });
    expectRefused(await fireAfter(accept, () => fireEvent.pointerDown(node, { pointerId: 1 })));
    expect(capture).not.toHaveBeenCalled();
    fireEvent.pointerDown(node, { pointerId: 2 });
    expect(capture).toHaveBeenCalledExactlyOnceWith(2);
    draw(node, 40);
    fireEvent.pointerUp(node, { pointerId: 2 });
    expect(live().layers.b!.opacity).toBe(0.4);
  });
});

describe('a handler kept from a render before the accepted rename', () => {
  const rename = () => act(() => editor.layers.updateLayer('b', { name: 'renamed' }, RENAME_LAYER_ACTION));

  it.fails('of the confirm button deletes nothing and leaves the newer request open', () => {
    open();
    fireEvent.click(deleteButton());
    const kept = reactProps(confirmButton()).onClick!;
    rename();
    fireEvent.click(deleteButton());
    const { layers, history } = live();

    act(() => kept({}));

    expect(live().layers).toBe(layers);
    expect(live().history).toBe(history);
    expect(screen.getByTestId('confirm-dialog')).toHaveTextContent('renamed');
    expectTakenOnce(REMOVE_ACTION, () => () => fireEvent.click(confirmButton()));
  });

  describe.each([
    ['key release', 'onKeyUp'],
    ['blur', 'onBlur'],
  ] as const)('of the %s of the slider', (_, handler) => {
    it.fails('writes nothing and leaves the newer draft', () => {
      open();
      const node = slider();
      draw(node, 70);
      const kept = reactProps(node)[handler]!;
      rename();
      draw(node, 40);
      const { layers, history } = live();

      act(() => kept({}));

      expect(live().layers).toBe(layers);
      expect(live().history).toBe(history);
      expect(node).toHaveAttribute('aria-valuetext', '40%');
      expectTakenOnce(SET_LAYER_OPACITY_ACTION, () => () => fireEvent.keyUp(node, { key: 'ArrowLeft' }));
    });
  });

  it('of the pointer release leaves the newer gesture of the same pointer alone', () => {
    open();
    const node = slider();
    fireEvent.pointerDown(node, { pointerId: 1 });
    draw(node, 70);
    const kept = reactProps(node).onPointerUp!;
    rename();
    fireEvent.pointerDown(node, { pointerId: 1 });
    draw(node, 40);
    const { layers, history } = live();

    act(() => kept({ pointerId: 1 }));

    expect(live().layers).toBe(layers);
    expect(live().history).toBe(history);
    expect(node).toHaveAttribute('aria-valuetext', '40%');
    expectTakenOnce(SET_LAYER_OPACITY_ACTION, () => () => fireEvent.pointerUp(node, { pointerId: 1 }));
  });
});

/** What the writers already refuse, so the same schedules take nothing today. */
const REFUSED_BY_THE_WRITER = [
  ['its layer was removed', () => editor.layers.removeLayer('b')],
  ['its layer was locked', () => editor.layers.updateLayer('b', { locked: true }, LOCK_LAYER_ACTION)],
  ['the document was replaced by one with the same layer ids', () => load('doc-next')],
] as const;

describe.each(REFUSED_BY_THE_WRITER)('control: after %s and before the drawer renders it', (_, accept) => {
  it.each(TERMINALS)('%s is refused', async (__, ___, arm) => {
    open();
    expectRefused(await fireAfter(accept, arm()));
  });
});

/** The Store's layers and History have moved, but layer `b` is the same object: refusing here would lose the user's action. */
describe('control: after another layer was renamed and before the drawer renders it', () => {
  const renameOther = () => editor.layers.updateLayer('a', { name: 'renamed' }, RENAME_LAYER_ACTION);

  it.each(TERMINALS)('%s on the unchanged layer is taken once', async (_, actionName, arm) => {
    open();
    const { before, after } = await fireAfter(renameOther, arm());
    expect(after.historyIndex).toBe(before.historyIndex + 1);
    expect(after.history).toHaveLength(before.history.length + 1);
    expect(after.history.at(-1)).toMatchObject({ layerId: 'b', actionName });
    if (actionName === REMOVE_ACTION) expect(after.layers.b).toBeUndefined();
    else expect(after.layers.b!.opacity).toBe(0.4);
    expect(after.layers.a).toBe(before.layers.a);
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('a press on the slider of the unchanged layer still captures the pointer', async () => {
    open();
    const node = slider();
    const capture = vi.fn();
    Object.defineProperty(node, 'setPointerCapture', { configurable: true, value: capture });
    await fireAfter(renameOther, () => fireEvent.pointerDown(node, { pointerId: 1 }));
    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    draw(node, 40);
    fireEvent.pointerUp(node, { pointerId: 1 });
    expect(live().layers.b!.opacity).toBe(0.4);
  });
});

/**
 * What a user does that leaves the accepted copy of a layer and the rendered one apart, each returning the layer to act on.
 * The drawer has drawn it all: nothing is stale, and every event must act.
 */
const REBUILT = [
  [
    'a new layer whose cache was promoted',
    async () => {
      fireEvent.click(screen.getByTestId('mobile-add-layer-button'));
      const id = live().activeLayerId!;
      // The accepted copy has the cache as soon as it is dispatched; wait for the one that is drawn.
      await waitFor(() => expect(editor.store.layers[id]?.bitmap).toBeTruthy());
      return id;
    },
  ],
  [
    'a reorder of the layers',
    async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move b down' }));
      return 'b';
    },
  ],
] as const;

describe.each(REBUILT)('control: after %s', (_, rebuild) => {
  /** The rendered layer is equal to the accepted one and is another object. */
  async function openRebuilt() {
    open();
    const id = await rebuild();
    expect(editor.store.layers[id]).toEqual(live().layers[id]);
    expect(editor.store.layers[id]).not.toBe(live().layers[id]);
    return id;
  }

  it.each(TERMINALS)('%s is taken once', async (__, actionName, arm) => {
    const id = await openRebuilt();
    expectTakenOnce(actionName, () => arm(id), id);
  });

  it('a press on the slider captures the pointer, and its gesture is taken once', async () => {
    const id = await openRebuilt();
    const node = slider(id);
    const capture = vi.fn();
    Object.defineProperty(node, 'setPointerCapture', { configurable: true, value: capture });
    expectTakenOnce(
      SET_LAYER_OPACITY_ACTION,
      () => {
        fireEvent.pointerDown(node, { pointerId: 1 });
        expect(capture).toHaveBeenCalledExactlyOnceWith(1);
        draw(node, 40);
        return () => fireEvent.pointerUp(node, { pointerId: 1 });
      },
      id
    );
  });
});

/** A promotion replaces the raster cache of the layer and nothing a user can see or History records. */
describe('control: after a cache-only republish of the layer and before the drawer renders it', () => {
  function openCached() {
    const cache = document.createElement('canvas');
    cache.width = size.width;
    cache.height = size.height;
    open(cache);
    return () => {
      const was = live().layers.b!;
      const bitmap = { ...size, close: vi.fn() } as unknown as ImageBitmap;
      editor.dispatch({
        type: 'PROMOTE_LAYER_PRESENTATIONS',
        payload: { promotions: [{ layerId: 'b', canvas: cache, bitmap }] },
      });
      expect(live().layers.b).not.toBe(was);
      expect(live().layers.b!.bitmap).toBe(bitmap);
    };
  }

  it.each(TERMINALS)('%s is taken once', async (_, actionName, arm) => {
    const promote = openCached();
    const { before, after } = await fireAfter(promote, arm());
    expect(after.history).toHaveLength(before.history.length + 1);
    expect(after.history.at(-1)).toMatchObject({ layerId: 'b', actionName });
    if (actionName === REMOVE_ACTION) expect(after.layers.b).toBeUndefined();
    else expect(after.layers.b!.opacity).toBe(0.4);
  });

  it.each(TERMINALS)('%s is taken once after the drawer has rendered again without it', async (_, actionName, arm) => {
    const promote = openCached();
    const fire = arm();
    const { before, after } = await fireAfter(promote, fire, renderAgain);
    expect(after.history).toHaveLength(before.history.length + 1);
    expect(after.history.at(-1)).toMatchObject({ layerId: 'b', actionName });
    if (actionName === REMOVE_ACTION) expect(after.layers.b).toBeUndefined();
    else expect(after.layers.b!.opacity).toBe(0.4);
  });

  // The render of the new cache ends the gesture, as it did before it; only the press itself is in question.
  it('a press on the slider still captures the pointer', async () => {
    const promote = openCached();
    const node = slider();
    const capture = vi.fn();
    Object.defineProperty(node, 'setPointerCapture', { configurable: true, value: capture });
    await fireAfter(promote, () => fireEvent.pointerDown(node, { pointerId: 1 }));
    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe('control: with nothing else accepted', () => {
  it.each(TERMINALS)('%s is taken once', (_, actionName, arm) => {
    open();
    expectTakenOnce(actionName, arm);
  });

  it('a row that is not the active layer takes an opacity edit', () => {
    open();
    const node = slider('a');
    fireEvent.pointerDown(node, { pointerId: 1 });
    draw(node, 40);
    fireEvent.pointerUp(node, { pointerId: 1 });

    expect(live().activeLayerId).toBe('b');
    expect(live().layers.a!.opacity).toBe(0.4);
    expect(live().history).toHaveLength(2);
    expect(live().history.at(-1)).toMatchObject({ layerId: 'a', actionName: SET_LAYER_OPACITY_ACTION });
  });

  it('a competing pointer neither captures, draws nor finishes the gesture of the owner', () => {
    open();
    const node = slider();
    const capture = vi.fn();
    Object.defineProperty(node, 'setPointerCapture', { configurable: true, value: capture });
    fireEvent.pointerDown(node, { pointerId: 1 });
    draw(node, 40);
    fireEvent.pointerDown(node, { pointerId: 2 });
    draw(node, 70);
    fireEvent.pointerUp(node, { pointerId: 2 });

    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    expect(node).toHaveAttribute('aria-valuetext', '40%');
    expect(live().history).toHaveLength(1);
    expectTakenOnce(SET_LAYER_OPACITY_ACTION, () => () => fireEvent.pointerUp(node, { pointerId: 1 }));
  });

  // Holds whether the failed press installs an owner (cancelled here) or is refused outright (PEWORK-2351).
  it('a press whose capture failed, once cancelled, does not stop a fresh gesture', () => {
    // The drawer may let the browser's refusal escape the handler; React reports that to the window.
    const swallow = (event: ErrorEvent) => event.preventDefault();
    window.addEventListener('error', swallow);
    try {
      open();
      const node = slider();
      const capture = vi.fn().mockImplementationOnce(() => {
        throw new DOMException('Pointer is no longer active', 'NotFoundError');
      });
      Object.defineProperty(node, 'setPointerCapture', { configurable: true, value: capture });
      fireEvent.pointerDown(node, { pointerId: 1 });
      fireEvent.pointerCancel(node, { pointerId: 1 });
      expect(live().history).toHaveLength(1);

      expectTakenOnce(SET_LAYER_OPACITY_ACTION, () => {
        fireEvent.pointerDown(node, { pointerId: 2 });
        draw(node, 40);
        return () => fireEvent.pointerUp(node, { pointerId: 2 });
      });
    } finally {
      window.removeEventListener('error', swallow);
    }
  });
});
