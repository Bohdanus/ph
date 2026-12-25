// OPEN DEFECT (PEWORK-1307 review). These two tests are written with it.fails ON PURPOSE: they describe the
// behaviour that is wanted and fail at HEAD, so the file passes while the defect stands and goes red the day
// it is fixed (then drop `.fails`).
//
// The defect: a press with a button other than the primary one (a right-click, a two-finger tap) is refused
// by useRect, yet handlePointerDown goes on to start a layer interaction for it, and its release does not
// end that interaction. The next primary press on empty canvas is then handed to useRect as a fresh
// rubber-band drag, and the layer of the stale interaction is RESIZED to that rectangle and a history entry
// is written. It is the same at the parent of the Auto-Select commit when the right-click lands on a layer;
// with Auto-Select off the right-click picks the active layer wherever it lands, so the Background no longer
// protects it.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos } from '../../../contexts/general-types.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import { HIDE_LAYER_ACTION, LOCK_LAYER_ACTION } from '../../../util/constants.ts';
import Reposition from '../../ToolbarsRight/Move/Reposition.tsx';
import { MoveToolArea } from '../MoveToolArea.tsx';

// The real store, tool settings, layer writer, hit tests and useRect. Only the outline is observed.
const ants = vi.hoisted(() => ({ draw: vi.fn(), clear: vi.fn() }));
vi.mock('../../../hooks/useAnts.ts', () => ({ useMarchingAnts: () => ants }));
vi.mock('../../../contexts/text-layer-edit.ts', () => ({ textLayerEditTarget: () => null }));
vi.mock('../../../hooks/useApp.ts', () => ({ useApp: () => ({ goToTool: vi.fn() }) }));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const DOC = { width: 40, height: 30 };
const ZOOM = 10;

type Name = 'bg' | 'low' | 'top' | 'lock' | 'hid' | 'txt';
const NAMES: Name[] = ['bg', 'low', 'top', 'lock', 'hid', 'txt'];

/** The scene, written down once, independently of the production hit test. Order is the array order. */
const SCENE: Record<Name, { pos: Pos | null; pixels: 'all' | 'left4' | 'none'; locked?: boolean; hidden?: boolean }> = {
  bg: { pos: null, pixels: 'all' },
  low: { pos: { x: 10, y: 10, width: 20, height: 10 }, pixels: 'all' },
  top: { pos: { x: 5, y: 5, width: 20, height: 20 }, pixels: 'left4' },
  lock: { pos: { x: 30, y: 1, width: 8, height: 6 }, pixels: 'all', locked: true },
  hid: { pos: { x: 2, y: 22, width: 10, height: 6 }, pixels: 'all', hidden: true },
  // A text layer that has no cached raster: it is hit by its box.
  txt: { pos: { x: 26, y: 20, width: 10, height: 6 }, pixels: 'none' },
};

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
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

const ids = {} as Record<Name, string>;
const area = () => document.querySelector('.area') as HTMLElement;
const layerOf = (name: Name): Layer => live().store.layers[ids[name]];

function add(name: Name) {
  const before = new Set(Object.keys(live().store.layers));
  const { pos } = SCENE[name];
  act(() => {
    if (pos) live().layers.createBlankLayer({ color: '#ff0000', opacity: 1, pos });
    else live().layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: { ...DOC } }, true);
  });
  ids[name] = Object.keys(live().store.layers).find((id) => !before.has(id))!;
}

/** Text with no cached raster is drawn from its source, so only its box can be hit. A move gives it one back. */
function dropRaster(name: Name) {
  Object.assign(layerOf(name), { bitmap: null, tmpCanvas: null, source: { kind: 'tool', args: { toolName: 'text' } } });
}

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
  for (const name of NAMES) add(name);
  Object.assign(area(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  await act(async () => {});
  for (const name of NAMES) {
    const layer = layerOf(name);
    const { pixels } = SCENE[name];
    if (pixels === 'none') dropRaster(name);
    for (const raster of [layer.tmpCanvas, layer.bitmap] as unknown as (PathPixelCanvas | null)[])
      raster?.pixels.forEach((_, index) => {
        if (pixels === 'left4' && Math.floor(index / 4) % raster.width >= 4) raster.pixels[index] = 0;
      });
  }
  act(() => {
    live().layers.updateLayer(ids.lock, { locked: true }, LOCK_LAYER_ACTION);
    live().layers.updateLayer(ids.hid, { visible: false }, HIDE_LAYER_ACTION);
  });
}

const fire = (
  type: 'pointerDown' | 'pointerMove' | 'pointerUp',
  x: number,
  y: number,
  extra: Record<string, unknown> = {}
) =>
  act(async () => {
    fireEvent[type](area(), { button: 0, buttons: 1, pointerId: 1, clientX: x * ZOOM, clientY: y * ZOOM, ...extra });
  });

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

describe('Move tool: a secondary-button press', () => {
  it.fails.each([
    ['on a layer, Auto-Select on', true, 28, 15],
    ['on the Background, Auto-Select off', false, 36.5, 28.5],
  ])('leaves nothing behind for the next drag on empty canvas: %s', async (_name, autoSelect, x, y) => {
    await mount();
    if (!autoSelect) await act(async () => fireEvent.click(screen.getByRole('checkbox', { name: 'Auto-Select' })));
    act(() => live().layers.setActiveLayer(ids.low));
    const { history } = live().store;
    const before = { ...layerOf('low').pos };

    await fire('pointerDown', x, y, { button: 2, buttons: 2 });
    await fire('pointerUp', x, y, { button: 2, buttons: 0 });
    await fire('pointerDown', 35.5, 3.5);
    await fire('pointerMove', 37.5, 6.5);
    await fire('pointerUp', 37.5, 6.5, { buttons: 0 });

    // Wanted: the layer is where it was and nothing was written. At HEAD it is resized to 2x3 at (35.5, 3.5).
    expect(layerOf('low').pos).toEqual(before);
    expect(live().store.history).toBe(history);
  });
});
