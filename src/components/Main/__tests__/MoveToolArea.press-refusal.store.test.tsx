// PEWORK-2172: a press Move will not act on leaves nothing armed, claimed, captured or resized.
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos } from '../../../contexts/general-types.ts';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import { MoveToolArea } from '../MoveToolArea.tsx';

// Real store, tool settings, layer writer, hit test and useRect. Only the outline is observed.
const ants = vi.hoisted(() => ({ draw: vi.fn(), clear: vi.fn() }));
vi.mock('../../../hooks/useAnts.ts', () => ({ useMarchingAnts: () => ants }));
vi.mock('../../../hooks/useApp.ts', () => ({ useApp: () => ({ goToTool: vi.fn() }) }));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const DOC = { width: 60, height: 50 };
/** Screen pixels per document pixel, so the 1-document-pixel cases are clear of the handles. */
const ZOOM = 10;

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

const area = () => document.querySelector('.area') as HTMLElement;
const at = (x: number, y: number, extra = {}) => ({
  button: 0,
  buttons: 1,
  pointerId: 1,
  clientX: x * ZOOM,
  clientY: y * ZOOM,
  ...extra,
});
const press = (x: number, y: number) => act(async () => void fireEvent.pointerDown(area(), at(x, y)));
const move = (x: number, y: number) => act(async () => void fireEvent.pointerMove(area(), at(x, y)));
const release = (x: number, y: number) => act(async () => void fireEvent.pointerUp(area(), at(x, y)));

function add(pos: Pos | null) {
  const before = new Set(Object.keys(live().store.layers));
  act(() => {
    if (pos) live().layers.createBlankLayer({ color: '#ff0000', opacity: 1, pos });
    else live().layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: { ...DOC } }, true);
  });
  return Object.keys(live().store.layers).find((id) => !before.has(id))!;
}

type Point = [x: number, y: number];
const LOW: Pos = { x: 25, y: 20, width: 15, height: 15 };
const TOP: Pos = { x: 5, y: 5, width: 25, height: 20 };
const ids = { low: '', top: '' };
const posOf = (id: string) => live().store.layers[id].pos;

/** A page held by another command, as while History replays. */
function holdPage() {
  const taken = openPhysicalScope().holdOperation('another command');
  if (!('held' in taken)) throw new Error(`the page was refused: ${taken.refused}`);
  return () => taken.held.release();
}

beforeEach(async () => {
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
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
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
  add(null);
  ids.low = add(LOW);
  ids.top = add(TOP);
  act(() => {
    live().layers.setActiveLayer(ids.top);
  });
  Object.assign(area(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  await act(async () => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a Move press that is not acted on (PEWORK-2172)', () => {
  it.each<[string, Point, Point]>([
    ['the body of the active layer', [10, 10], [13, 13]],
    ['a handle of the active layer', [30, 15], [34, 15]],
  ])('arms nothing when the page is held at a press on %s', async (_name, from, to) => {
    const entries = live().store.history.length;

    const letGo = holdPage();
    await press(...from);
    letGo();
    await move(...to);
    await release(...to);

    expect(posOf(ids.top)).toMatchObject(TOP);
    expect(live().store.history).toHaveLength(entries);
    expect(area().releasePointerCapture).toHaveBeenCalledWith(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('keeps the active frame when choosing the pressed layer is refused', async () => {
    const letGo = holdPage();
    await press(35, 30);
    letGo();
    await release(35, 30);

    // The corner of the layer below, outside the active one: dragging from it must not resize the active layer.
    await press(40, 35);
    await move(43, 38);
    await release(43, 38);

    expect(posOf(ids.top)).toMatchObject(TOP);
  });

  it('keeps no foreign frame when the active layer has none of its own', async () => {
    await act(async () => live().layers.toggleVisibility(ids.top));

    const letGo = holdPage();
    await press(35, 30);
    letGo();
    await release(35, 30);
    await press(40, 35);
    await move(43, 38);
    await release(43, 38);

    // The hidden layer keeps its place: the drag went to the layer under the pointer.
    expect(posOf(ids.top)).toMatchObject(TOP);
    expect(posOf(ids.low)).toMatchObject({ ...LOW, x: LOW.x + 3, y: LOW.y + 3 });
  });

  it('takes no press while React has not drawn an accepted layer that covers the point', async () => {
    const entries = live().store.history.length;
    await act(async () => {
      live().layers.createBlankLayer({ color: '#00ff00', opacity: 1, pos: { x: 0, y: 0, width: 35, height: 30 } });
      live().layers.setActiveLayer(ids.top);
      fireEvent.pointerDown(area(), at(10, 10));
    });
    await move(13, 13);
    await release(13, 13);

    expect(posOf(ids.top)).toMatchObject(TOP);
    // The new layer's own step and nothing from the drag.
    expect(live().store.history).toHaveLength(entries + 1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('moves the active layer on an ordinary press after a refused one', async () => {
    const letGo = holdPage();
    await press(10, 10);
    letGo();
    await release(10, 10);
    const entries = live().store.history.length;

    await press(10, 10);
    await move(13, 13);
    await release(13, 13);

    expect(posOf(ids.top)).toMatchObject({ ...TOP, x: 8, y: 8 });
    expect(live().store.history).toHaveLength(entries + 1);
  });
});
