/**
 * A name being typed belongs to the exact layer it was opened on. It does not overwrite a newer accepted layer under the
 * same id, and once that layer is replaced or removed, or the edit is cancelled, nothing brings the draft back
 * (PEWORK-2366).
 *
 * The stale schedules are made with one `act`: the real Store accepts the replacement, and the event reaches the label
 * before React renders again.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '@/__tests__/fixtures/canvas.ts';
import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import type { Layer, LayersRecord } from '@/contexts/layer-types.ts';
import { StoreProvider, useStore } from '@/contexts/StoreContext.tsx';
import { useHistory } from '@/contexts/useHistory.ts';
import { resetDocumentGestures } from '@/hooks/document-gesture.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION, SET_LAYER_OPACITY_ACTION } from '@/util/constants.ts';
import LayersTab from '../LayersTab.tsx';

vi.mock('@/contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({
    toolArgs: { toolName: 'move' },
    getToolArgs: () => ({ toolName: 'move' }),
    setToolArgs: () => undefined,
    requestTextEditFocus: () => undefined,
  }),
}));

const update = vi.hoisted(() => vi.fn());
vi.mock('@/contexts/useLayer.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/contexts/useLayer.ts')>();
  return {
    ...real,
    useLayers: () => {
      const layers = real.useLayers();
      return {
        ...layers,
        updateLayer: (...args: Parameters<typeof layers.updateLayer>) => {
          update(...args);
          return layers.updateLayer(...args);
        },
      };
    },
  };
});

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };

let editor: {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  history: ReturnType<typeof useHistory>;
};
function Harness() {
  const [store, dispatch] = useStore();
  const history = useHistory();
  useEffect(() => {
    editor = { store, dispatch, history };
  });
  return <LayersTab />;
}

const live = () => editor.store.getCurrentState();

const layer = (id: string, order: number, name: string, color = '#ffffff'): Layer => ({
  ...createMockLayer({ id, name, order, isBedrock: false, pos: frame }),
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

function open() {
  render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  act(() => load('doc-rename', { a: layer('a', 1, 'Sky'), b: layer('b', 0, 'Land') }));
}

const replaceLayers = (layers: LayersRecord) => editor.dispatch({ type: 'SET_LAYERS', payload: layers });
/** Another layer under the id `a`, with other content, in the same document and revision. */
const replaceA = (name: string) => replaceLayers({ ...live().layers, a: layer('a', 1, name, '#00ff00') });

const label = (id = 'a') =>
  screen
    .getAllByTestId('layer-row')
    .find((row) => row.dataset.layerId === id)!
    .querySelector<HTMLElement>('[data-testid="layer-name"]')!;
const editing = (id = 'a') => label(id).getAttribute('contenteditable') === 'true';
const begin = (id = 'a') => fireEvent.doubleClick(label(id));
/** The browser edits the text node in place, behind React. */
const write = (name: string, id = 'a') => {
  label(id).firstChild!.nodeValue = name;
};
const type = (name: string) => {
  begin();
  write(name);
};

/** Every way a typed name is submitted. */
const SUBMIT = [
  ['a blur', () => fireEvent.blur(label())],
  ['Enter', () => fireEvent.keyDown(label(), { key: 'Enter' })],
] as const;

const renames = () => live().history.filter((entry) => entry.actionName === RENAME_LAYER_ACTION);

/** Nothing was written, and the label shows what the Store holds. */
function expectRefused(name: string) {
  expect(update).not.toHaveBeenCalled();
  expect(renames()).toHaveLength(0);
  expect(live().layers.a?.name).toBe(name);
  expect(label().textContent).toBe(name);
  expect(editing()).toBe(false);
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  update.mockReset();
  vi.restoreAllMocks();
});

/** Gives `a` the canvas a stroke leaves, and returns what promotes it to a bitmap. */
function paint() {
  const canvas = document.createElement('canvas');
  act(() => replaceLayers({ ...live().layers, a: { ...live().layers.a!, bitmap: null, tmpCanvas: canvas } }));
  return () =>
    editor.dispatch({
      type: 'PROMOTE_LAYER_PRESENTATIONS',
      payload: { promotions: [{ layerId: 'a', canvas, bitmap: createMockImageBitmap(size.width, size.height) }] },
    });
}

/** Publications that swap only the bitmap of `a`: each returns what publishes it. */
const SWAPS = [
  ['a presentation promotion', paint],
  [
    'a background composition',
    () => () =>
      editor.store.publishRuntimePresentation({
        ...live().layers,
        a: { ...live().layers.a!, bitmap: createMockImageBitmap(size.width, size.height) },
      }),
  ],
] as const;

/** Writes whose reducer copies the layer once per run, so that no row then shows the accepted object. */
const COPYING = [
  ['a presentation promotion', () => act(paint())],
  ['a reorder', () => void fireEvent.click(screen.getByTestId('layers-arrange-send-backward'))],
] as const;

describe.each(SUBMIT)('a draft submitted by %s', (_, submit) => {
  it('does not overwrite a layer replaced before React renders', () => {
    open();
    type('Draft');
    label().focus();
    act(() => {
      replaceA('Newer');
      submit();
    });
    expectRefused('Newer');
  });

  it('does not open on a row that is older than the accepted layer', () => {
    open();
    act(() => {
      replaceA('Newer');
      begin();
    });
    expect(editing()).toBe(false);
    act(() => void submit());
    expect(update).not.toHaveBeenCalled();
    expect(live().layers.a?.name).toBe('Newer');
  });
});

describe('a draft whose layer a render shows to be replaced', () => {
  it.each([
    ['with another name', 'Newer'],
    ['with the same name', 'Sky'],
  ])('ends, and restores the accepted name of a replacement %s', (_, name) => {
    open();
    type('Draft');
    act(() => replaceA(name));
    expect(editing()).toBe(false);
    expect(label().textContent).toBe(name);
    fireEvent.blur(label());
    expectRefused(name);
  });

  it('does not revive when the original layer object comes back', () => {
    open();
    const original = live().layers;
    type('Draft');
    act(() => replaceA('Sky'));
    act(() => replaceLayers(original));
    expect(live().layers.a).toBe(original.a);
    expect(editing()).toBe(false);
    fireEvent.blur(label());
    expectRefused('Sky');
  });

  it('does not come back with a removed row that is restored', () => {
    open();
    const original = live().layers;
    type('Draft');
    act(() => replaceLayers({ b: original.b! }));
    act(() => replaceLayers(original));
    expect(editing()).toBe(false);
    fireEvent.blur(label());
    expectRefused('Sky');
  });

  it('ends when the document is replaced under the same id and the same layer objects', () => {
    open();
    const layers = live().layers;
    type('Draft');
    act(() => load('doc-rename', layers));
    expect(editing()).toBe(false);
    fireEvent.blur(label());
    expectRefused('Sky');
  });
});

describe.each(SWAPS)('a draft while %s swaps only the bitmap', (_, prepare) => {
  /** Opens a draft on `a` and returns the swap, with the bitmap it replaces. */
  const drafting = () => {
    open();
    const swap = prepare();
    type('Draft');
    label().focus();
    return { swap, bitmap: live().layers.a!.bitmap };
  };

  it('stays open and focused, and commits', () => {
    const { swap, bitmap } = drafting();
    act(() => void swap());
    expect(live().layers.a!.bitmap).not.toBe(bitmap);
    expect(editing()).toBe(true);
    expect(document.activeElement).toBe(label());
    expect(label().textContent).toBe('Draft');
    fireEvent.blur(label());
    expect(update).toHaveBeenCalledOnce();
    expect(live().layers.a?.name).toBe('Draft');
    expect(label().textContent).toBe('Draft');
  });

  it('commits when submitted before React renders the swap', () => {
    const { swap, bitmap } = drafting();
    act(() => {
      swap();
      expect(live().layers.a!.bitmap).not.toBe(bitmap);
      fireEvent.blur(label());
    });
    expect(update).toHaveBeenCalledOnce();
    expect(live().layers.a?.name).toBe('Draft');
  });

  it('is still ended by a replacement that follows', () => {
    const { swap } = drafting();
    act(() => void swap());
    act(() => replaceA('Sky'));
    expect(editing()).toBe(false);
    fireEvent.blur(label());
    expectRefused('Sky');
  });
});

describe('a cancelled draft', () => {
  it('restores the accepted name on Escape, and a late blur writes nothing', () => {
    open();
    type('Draft');
    label().focus();
    act(() => {
      replaceA('Newer');
      fireEvent.keyDown(label(), { key: 'Escape' });
    });
    fireEvent.blur(label());
    expectRefused('Newer');
  });

  it('takes a fresh edit afterwards', () => {
    open();
    type('Draft');
    fireEvent.keyDown(label(), { key: 'Escape' });
    expectRefused('Sky');
    type('Sea');
    fireEvent.blur(label());
    expect(update).toHaveBeenCalledOnce();
    expect(live().layers.a?.name).toBe('Sea');
  });

  it('is not ended again by a blur from another label, and does not end that label’s draft', () => {
    open();
    type('Draft');
    begin('b');
    write('Water', 'b');
    fireEvent.blur(label('a'));
    expect(update).not.toHaveBeenCalled();
    expect(label('a').textContent).toBe('Sky');
    expect(editing('b')).toBe(true);
    fireEvent.blur(label('b'));
    expect(update).toHaveBeenCalledExactlyOnceWith('b', { name: 'Water' }, RENAME_LAYER_ACTION);
    expect(live().layers.a?.name).toBe('Sky');
  });
});

describe('a draft on the accepted layer', () => {
  it.each(SUBMIT)('is committed once by %s, keeping the bitmap, and Undo restores the name', async (_, submit) => {
    open();
    const { a } = live().layers;
    const entries = live().history.length;
    type(' Sea ');
    label().focus();
    act(() => void submit());
    fireEvent.blur(label());
    expect(update).toHaveBeenCalledOnce();
    expect(live().history).toHaveLength(entries + 1);
    expect(renames()).toHaveLength(1);
    expect(live().layers.a?.name).toBe('Sea');
    expect(live().layers.a?.bitmap).toBe(a!.bitmap);
    expect(label().textContent).toBe('Sea');

    await act(async () => {
      await editor.history.undo();
    });
    expect(live().layers.a).toMatchObject({ name: 'Sky', source: a!.source });
    expect(label().textContent).toBe('Sky');
  });

  it('is renamed twice in a row, and again after an opacity change', () => {
    open();
    for (const name of ['Sea', 'Lake']) {
      type(name);
      fireEvent.blur(label());
      expect(live().layers.a?.name).toBe(name);
      expect(label().textContent).toBe(name);
    }
    const slider = screen.getByRole('slider', { name: 'Layer opacity' });
    fireEvent.change(slider, { target: { value: '40' } });
    fireEvent.keyUp(slider, { key: 'ArrowLeft' });
    expect(live().layers.a?.opacity).toBe(0.4);
    type('Pond');
    fireEvent.blur(label());
    expect(live().layers.a?.name).toBe('Pond');
    expect(renames()).toHaveLength(3);
  });

  it('still ends a draft, and refuses a stale submit, on a layer that was already written', () => {
    open();
    type('Sea');
    fireEvent.blur(label());
    update.mockReset();
    type('Draft');
    act(() => {
      replaceA('Newer');
      fireEvent.blur(label());
    });
    expect(update).not.toHaveBeenCalled();
    expect(live().layers.a?.name).toBe('Newer');
    expect(label().textContent).toBe('Newer');
    type('Draft');
    act(() => replaceA('Newest'));
    expect(editing()).toBe(false);
    expect(label().textContent).toBe('Newest');
  });

  it.each(COPYING)('is renamed twice in a row after %s', (_, copy) => {
    open();
    copy();
    expect(editor.store.layers.a).not.toBe(live().layers.a);
    for (const name of ['Sea', 'Lake']) {
      type(name);
      expect(editing()).toBe(true);
      fireEvent.blur(label());
      expect(live().layers.a?.name).toBe(name);
      expect(label().textContent).toBe(name);
    }
    expect(renames()).toHaveLength(2);
  });

  it.each([
    ['an empty', ''],
    ['a whitespace', '   '],
  ])('restores the accepted name after %s one', (_, name) => {
    open();
    begin();
    write(name);
    fireEvent.blur(label());
    expectRefused('Sky');
  });

  it('commits before an Opacity press is tied to the renamed layer (PEWORK-2268)', () => {
    open();
    const slider = screen.getByRole('slider', { name: 'Layer opacity' });
    slider.setPointerCapture = vi.fn();
    type('Sea');
    label().focus();
    fireEvent.pointerDown(slider, { pointerId: 1 });
    expect(update).toHaveBeenCalledExactlyOnceWith('a', { name: 'Sea' }, RENAME_LAYER_ACTION);
    fireEvent.change(slider, { target: { value: '40' } });
    fireEvent.pointerUp(slider, { pointerId: 1 });
    expect(update).toHaveBeenLastCalledWith('a', { opacity: 0.4 }, SET_LAYER_OPACITY_ACTION);
    expect(live().layers.a).toMatchObject({ name: 'Sea', opacity: 0.4 });
  });
});
