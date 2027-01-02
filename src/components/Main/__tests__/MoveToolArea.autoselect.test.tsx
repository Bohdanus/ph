import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos } from '../../../contexts/general-types.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import { HIDE_LAYER_ACTION, LOCK_LAYER_ACTION } from '../../../util/constants.ts';
import { getPersistedToolSettingFields } from '../../../util/tool-settings-storage.ts';
import Reposition from '../../ToolbarsRight/Move/Reposition.tsx';
import { MoveToolArea } from '../MoveToolArea.tsx';

// Real store, tool settings, layer writer, hit test and useRect. Only the outline is observed.
const ants = vi.hoisted(() => ({ draw: vi.fn(), clear: vi.fn() }));
vi.mock('../../../hooks/useAnts.ts', () => ({ useMarchingAnts: () => ants }));
const textLayerEditTarget = vi.hoisted(() => vi.fn((_layer: { id: string }) => null));
vi.mock('../../../contexts/text-layer-edit.ts', () => ({ textLayerEditTarget }));
vi.mock('../../../hooks/useApp.ts', () => ({ useApp: () => ({ goToTool: vi.fn() }) }));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const DOC = { width: 40, height: 30 };
/** Screen pixels per document pixel, so the 1-document-pixel cases are clear of the handles. */
const ZOOM = 10;

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}
const probe: { current: ReturnType<typeof useHarness> | null } = { current: null };
const live = () => probe.current!;

function Harness() {
  const value = useHarness();
  useLayoutEffect(() => {
    probe.current = value;
  });
  return (
    <CurrentToolProvider>
      <Reposition />
      <MoveToolArea className="area" />
    </CurrentToolProvider>
  );
}

function container() {
  const element = document.createElement('div');
  const width = DOC.width * ZOOM;
  const height = DOC.height * ZOOM;
  element.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
  for (const [key, value] of Object.entries({
    clientLeft: 0,
    clientTop: 0,
    clientWidth: width,
    clientHeight: height,
    offsetWidth: width,
    offsetHeight: height,
  }))
    Object.defineProperty(element, key, { configurable: true, value });
  return element;
}

const LOW: Pos = { x: 10, y: 10, width: 20, height: 10 };
const TOP: Pos = { x: 5, y: 5, width: 20, height: 20 };
const ids = { bg: '', low: '', top: '' };

function add(pos: Pos | null) {
  const before = new Set(Object.keys(live().store.layers));
  act(() => {
    if (pos) live().layers.createBlankLayer({ color: '#ff0000', opacity: 1, pos });
    else live().layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: { ...DOC } }, true);
  });
  return Object.keys(live().store.layers).find((id) => !before.has(id))!;
}

/**
 * A white Background, a solid `low` at (10, 10)-(30, 20) and, over it, a `top` at (5, 5)-(25, 25)
 * with pixels only in its columns x < 9.
 */
async function mount() {
  render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  act(() => {
    live().dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' });
    live().store.containerRef.current = container();
    live().store.toolOverlayRef.current = document.createElement('canvas');
    live().store.rectOverlayRef.current = document.createElement('canvas');
  });
  ids.bg = add(null);
  ids.low = add(LOW);
  ids.top = add(TOP);
  Object.assign(area(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  await act(async () => {});
  const { tmpCanvas, bitmap } = layer('top');
  for (const raster of [tmpCanvas, bitmap] as unknown as (PathPixelCanvas | null)[])
    raster?.pixels.forEach((_, index) => {
      if (Math.floor(index / 4) % raster.width >= 4) raster.pixels[index] = 0;
    });
}

const layer = (name: keyof typeof ids): Layer => live().store.layers[ids[name]];
const active = () => Object.entries(ids).find(([, id]) => id === live().store.activeLayerId)?.[0] ?? null;
const activate = (name: keyof typeof ids | null) => act(() => live().layers.setActiveLayer(name && ids[name]));
const at = (name: keyof typeof ids) => ({ x: layer(name).pos.x, y: layer(name).pos.y });
const area = () => document.querySelector('.area') as HTMLElement;
const pointer = (type: 'pointerDown' | 'pointerMove' | 'pointerUp', x: number, y: number, extra = {}) =>
  act(async () => {
    fireEvent[type](area(), {
      button: 0,
      buttons: 1,
      pointerId: 1,
      clientX: x * ZOOM,
      clientY: y * ZOOM,
      ...extra,
    });
  });
async function drag(x: number, y: number, dx: number, dy: number, extra = {}) {
  await pointer('pointerDown', x, y, extra);
  await pointer('pointerMove', x + dx, y + dy);
  await pointer('pointerUp', x + dx, y + dy);
}
const turnOff = () => act(async () => fireEvent.click(screen.getByRole('checkbox', { name: 'Auto-Select' })));
const outlined = () => {
  const drawn = ants.draw.mock.invocationCallOrder.at(-1) ?? 0;
  if (drawn < (ants.clear.mock.invocationCallOrder.at(-1) ?? 0)) return null;
  const { id } = ants.draw.mock.lastCall![0] as Layer;
  return Object.entries(ids).find(([, value]) => value === id)![0];
};

beforeEach(() => {
  stubPathPixelCanvas();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async ({ width, height, pixels }: PathPixelCanvas) => ({
      width,
      height,
      pixels: new Uint8ClampedArray(pixels),
      close: vi.fn(),
    }))
  );
  lastSavedSettings.reposition = { ...defaultSettings.reposition };
  ants.draw.mockClear();
  ants.clear.mockClear();
  resetDocumentGestures();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Move tool with Auto-Select on', () => {
  it('drags the layer below through a transparent part of the active layer, as one entry', async () => {
    await mount();
    const entries = live().store.history.length;
    expect(active()).toBe('top');

    await drag(15, 15, 3, 2);
    expect(active()).toBe('low');
    expect(at('low')).toEqual({ x: 13, y: 12 });
    expect(at('top')).toEqual({ x: 5, y: 5 });
    expect(live().store.history).toHaveLength(entries + 1);

    await act(async () => live().history.undo());
    expect(at('low')).toEqual({ x: 10, y: 10 });
  });

  it('drags the top layer by its pixels, even inside the box of the active layer below', async () => {
    await mount();
    await act(async () => {
      await live().layers.updateLayerByTool({
        id: ids.low,
        toolArgs: { toolName: 'reposition', move: { x: 2, y: 10 } },
      });
    });
    activate('low');
    await drag(7, 15, 2, 0);
    expect(active()).toBe('top');
    expect(at('top')).toEqual({ x: 7, y: 5 });
  });

  it('drags a hollow layer by its empty interior when only the Background is under it', async () => {
    await mount();
    activate('low');
    await drag(15, 23, 1, 1);
    expect(active()).toBe('top');
    expect(at('top')).toEqual({ x: 6, y: 6 });
  });

  it('selects without a history entry on a click', async () => {
    await mount();
    const { history } = live().store;
    await drag(15, 15, 0, 0);
    expect(active()).toBe('low');
    expect(live().store.history).toBe(history);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('selects a locked layer or the Background and moves nothing', async () => {
    await mount();
    act(() => live().layers.updateLayer(ids.low, { locked: true }, LOCK_LAYER_ACTION));
    const { history } = live().store;
    await drag(15, 15, 3, 2);
    expect(active()).toBe('low');
    expect([at('low'), at('top')]).toEqual([
      { x: 10, y: 10 },
      { x: 5, y: 5 },
    ]);

    await drag(35, 27, 3, 2);
    expect(active()).toBe('bg');
    expect(live().store.history).toBe(history);
  });

  it('never picks a hidden layer, active or not', async () => {
    await mount();
    act(() => live().layers.updateLayer(ids.top, { visible: false }, HIDE_LAYER_ACTION));
    await drag(7, 15, 2, 0);
    expect(active()).toBe('bg');
    expect(at('top')).toEqual({ x: 5, y: 5 });
  });

  it.each([
    [15, 15],
    [7, 15],
    [15, 23],
    [27, 15],
    [35, 27],
  ])('outlines at (%i, %i) the layer a press there selects', async (x, y) => {
    await mount();
    activate('bg');
    await pointer('pointerMove', x, y, { buttons: 0 });
    const hovered = outlined();
    const { cursor } = area().style;
    await pointer('pointerDown', x, y);
    expect(hovered ?? 'bg').toBe(active());
    expect(cursor).toBe(active() === 'bg' ? 'not-allowed' : '');
  });

  it('outlines the layer below inside the active box, and drops the outline over active pixels', async () => {
    await mount();
    await pointer('pointerMove', 15, 15, { buttons: 0 });
    expect(outlined()).toBe('low');
    await pointer('pointerMove', 7, 15, { buttons: 0 });
    expect(outlined()).toBeNull();
  });
});

describe('Move tool with Auto-Select off', () => {
  it.each([
    ['over another layer', 28, 15],
    ['over the Background', 35, 27],
    ['inside its own box', 7, 15],
  ])('drags the active layer from a press %s', async (_name, x, y) => {
    await mount();
    await turnOff();
    const entries = live().store.history.length;
    await drag(x, y, 2, 1);
    expect(active()).toBe('top');
    expect(at('top')).toEqual({ x: 7, y: 6 });
    expect(at('low')).toEqual({ x: 10, y: 10 });
    expect(live().store.history).toHaveLength(entries + 1);
  });

  it('records nothing for a click and keeps the active layer', async () => {
    await mount();
    await turnOff();
    const { history } = live().store;
    await drag(28, 15, 0, 0);
    expect(active()).toBe('top');
    expect(live().store.history).toBe(history);
  });

  it('offers a double-click to the active layer only', async () => {
    await mount();
    const askedFor = () => {
      textLayerEditTarget.mockClear();
      fireEvent.doubleClick(area(), { clientX: 28 * ZOOM, clientY: 15 * ZOOM });
      return textLayerEditTarget.mock.calls.map(([asked]) => asked.id);
    };
    expect(askedFor()).toEqual([ids.low]);
    await turnOff();
    expect(askedFor()).toEqual([]);
    activate('low');
    expect(askedFor()).toEqual([ids.low]);
  });

  // Both edges of the frame move by the same delta, and `(x2 + dx) - (x1 + dx)` is not bit-equal to the old width
  // (PEWORK-2297). That difference is not a resize.
  it('records a move, not a resize, for a drag of a layer with a fractional frame', async () => {
    await mount();
    await turnOff();
    const frame = { x: 5.1, y: 5.3, width: 20.663807890223, height: 19.4991423670669 };
    await act(async () => {
      await live().layers.updateLayerByTool({ id: ids.top, toolArgs: { toolName: 'reposition', resize: frame } });
    });

    for (const [dx, dy] of [
      [3, 2],
      [-1, 3],
      [2, -4],
    ] as const) {
      const { x, y } = at('top');
      await drag(x + 10, y + 10, dx, dy);
      expect(live().store.history.at(-1)!.args).toMatchObject({ toolName: 'reposition', move: expect.anything() });
      expect(live().store.history.at(-1)!.args).not.toHaveProperty('resize');
      expect(layer('top').pos).toMatchObject({ width: frame.width, height: frame.height });
    }
  });

  it('keeps the resize handles working', async () => {
    await mount();
    await turnOff();
    await drag(25, 25, 4, 4);
    expect(layer('top').pos).toEqual({ x: 5, y: 5, width: 24, height: 24 });
  });

  it.each<[string, () => void]>([
    ['locked', () => live().layers.updateLayer(ids.top, { locked: true }, LOCK_LAYER_ACTION)],
    ['hidden', () => live().layers.updateLayer(ids.top, { visible: false }, HIDE_LAYER_ACTION)],
    ['the Background', () => live().layers.setActiveLayer(ids.bg)],
    ['missing', () => live().layers.setActiveLayer(null)],
  ])('refuses the press and changes no selection when the active layer is %s', async (_name, arrange) => {
    await mount();
    await turnOff();
    act(arrange);
    const { history, activeLayerId, layers } = live().store;
    await pointer('pointerMove', 15, 15, { buttons: 0 });
    expect(area().style.cursor).toBe('not-allowed');
    expect(outlined()).toBeNull();
    await pointer('pointerDown', 15, 15);
    expect(isDocumentGestureOpen()).toBe(false);
    await pointer('pointerMove', 19, 19);
    await pointer('pointerUp', 19, 19);
    expect(live().store).toMatchObject({ activeLayerId });
    expect(live().store.history).toBe(history);
    expect(live().store.layers).toEqual(layers);
  });

  it('is saved as a setting and stays out of history and the document', async () => {
    await mount();
    await turnOff();
    expect(lastSavedSettings.reposition.autoSelect).toBe(false);
    expect(getPersistedToolSettingFields('reposition')).toEqual(['autoSelect']);
    await drag(35, 27, 2, 1);
    const { history, durableDocument, layers } = live().store;
    expect(history.at(-1)!.args).toEqual({ toolName: 'reposition', move: { x: 7, y: 6 } });
    expect(JSON.stringify([history, durableDocument, layers])).not.toContain('autoSelect');
  });
});

describe('Move tool Auto-Select modifier', () => {
  it('inverts either setting for one press', async () => {
    await mount();
    await drag(28, 15, 1, 0, { ctrlKey: true });
    expect([active(), at('top').x]).toEqual(['top', 6]);

    await turnOff();
    await drag(28, 15, 1, 0, { ctrlKey: true });
    expect([active(), at('low').x]).toEqual(['low', 11]);
    activate('top');
    await drag(28, 15, 1, 0);
    expect([active(), at('top').x]).toEqual(['top', 7]);
  });

  it('drops the hover outline when the pointer leaves the canvas with no button down', async () => {
    await mount();
    await pointer('pointerMove', 15, 15, { buttons: 0 });
    expect(outlined()).toBe('low');
    await act(
      async () => void fireEvent.pointerLeave(area(), { pointerId: 1, clientX: 15 * ZOOM, clientY: 15 * ZOOM })
    );
    expect(outlined()).toBeNull();
  });

  it('is read at the press: a change during the drag keeps the same layer', async () => {
    await mount();
    await pointer('pointerDown', 28, 15, { ctrlKey: true });
    act(() => void fireEvent.keyUp(window, { key: 'Control' }));
    await pointer('pointerMove', 30, 15);
    act(() => void fireEvent.keyDown(window, { key: 'Control', ctrlKey: true }));
    await pointer('pointerUp', 30, 15, { ctrlKey: true });
    expect([active(), at('top').x, at('low').x]).toEqual(['top', 7, 10]);
  });

  it('updates the hover outline while the pointer rests', async () => {
    await mount();
    await pointer('pointerMove', 28, 15, { buttons: 0 });
    expect(outlined()).toBe('low');
    act(() => void fireEvent.keyDown(window, { key: 'Control', ctrlKey: true }));
    expect(outlined()).toBeNull();
    act(() => void fireEvent.keyUp(window, { key: 'Control' }));
    expect(outlined()).toBe('low');
  });

  it('is Cmd on a Mac, where a Ctrl press opens the menu and starts nothing', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    await mount();
    const { history } = live().store;
    await pointer('pointerDown', 28, 15, { ctrlKey: true });
    expect(isDocumentGestureOpen()).toBe(false);
    // The menu swallows the release, and the next move must not drag.
    await pointer('pointerMove', 32, 15, { buttons: 0 });
    expect(active()).toBe('top');
    expect(live().store.history).toBe(history);

    await drag(28, 15, 1, 0, { metaKey: true });
    expect([active(), at('top').x, at('low').x]).toEqual(['top', 6, 10]);
  });
});

describe('stale Auto-Select press (PEWORK-2172)', () => {
  it('releases pointer capture without starting a move when the old target was removed', async () => {
    await mount();
    const target = area();
    const release = vi.mocked(target.releasePointerCapture);
    act(() => {
      live().layers.removeLayer(ids.low);
      expect(live().store.getCurrentState().layers[ids.low]).toBeUndefined();
      expect(target.isConnected).toBe(true);
      fireEvent.pointerDown(target, { button: 0, buttons: 1, pointerId: 7, clientX: 15 * ZOOM, clientY: 15 * ZOOM });
      expect(isDocumentGestureOpen()).toBe(false);
      expect(release).toHaveBeenCalledWith(7);
      expect(live().store.getCurrentState().activeLayerId).toBe(ids.top);
    });
    await drag(7, 15, 2, 0);
    expect(at('top')).toEqual({ x: 7, y: 5 });
  });

  it('refuses a stale press when the formerly movable target became locked', async () => {
    await mount();
    const target = area();
    act(() => {
      live().layers.updateLayer(ids.low, { locked: true }, LOCK_LAYER_ACTION);
      expect(live().store.getCurrentState().layers[ids.low]?.locked).toBe(true);
      fireEvent.pointerDown(target, { button: 0, buttons: 1, pointerId: 7, clientX: 15 * ZOOM, clientY: 15 * ZOOM });
      expect(isDocumentGestureOpen()).toBe(false);
      expect(target.releasePointerCapture).toHaveBeenCalledWith(7);
      expect(live().store.getCurrentState().activeLayerId).toBe(ids.top);
    });
  });

  it('refuses a stale handle press when the active target was removed', async () => {
    await mount();
    const target = area();
    act(() => {
      live().layers.removeLayer(ids.top);
      expect(live().store.getCurrentState().layers[ids.top]).toBeUndefined();
      fireEvent.pointerDown(target, { button: 0, buttons: 1, pointerId: 7, clientX: 7 * ZOOM, clientY: 15 * ZOOM });
      expect(isDocumentGestureOpen()).toBe(false);
      expect(target.releasePointerCapture).toHaveBeenCalledWith(7);
    });
  });
});
