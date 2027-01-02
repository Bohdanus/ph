import { act, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos } from '../../../contexts/general-types.ts';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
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

const BOX: Pos = { x: 5, y: 5, width: 20, height: 10 };
const ids = { bg: '', box: '' };

function add(pos: Pos | null) {
  const before = new Set(Object.keys(live().store.layers));
  act(() => {
    if (pos) live().layers.createBlankLayer({ color: '#ff0000', opacity: 1, pos });
    else live().layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: { ...DOC } }, true);
  });
  return Object.keys(live().store.layers).find((id) => !before.has(id))!;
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
  ids.bg = add(null);
  ids.box = add(BOX);
  Object.assign(area(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  await act(async () => {});
}

const box = () => live().store.layers[ids.box].pos;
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
const move = (x: number, y: number, extra = {}) => act(async () => void fireEvent.pointerMove(area(), at(x, y, extra)));
const release = (x: number, y: number) => act(async () => void fireEvent.pointerUp(area(), at(x, y)));
/** Release while another command holds the page: the real layer writer refuses such a commit. */
async function releaseWhilePageHeld(x: number, y: number) {
  const taken = openPhysicalScope().holdOperation('another command');
  if (!('held' in taken)) throw new Error(`the page was refused: ${taken.refused}`);
  try {
    await release(x, y);
  } finally {
    taken.held.release();
  }
}
const cursorAt = async (x: number, y: number) => {
  await move(x, y, { buttons: 0 });
  return area().style.cursor;
};

type Point = [x: number, y: number];
/** A drag of the frame's body and one of its right edge: where to press, where to release, and the frame it asks for. */
const DRAGS: [name: string, from: Point, to: Point, asked: Pos][] = [
  ['move', [15, 10], [21, 13], { x: 11, y: 8, width: 20, height: 10 }],
  ['resize', [25, 10], [29, 10], { x: 5, y: 5, width: 24, height: 10 }],
];
/** The middle of a frame's right edge, which shows the resize cursor only where the frame is. */
const rightEdge = (frame: Pos): Point => [frame.x + frame.width, frame.y + frame.height / 2];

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
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Move release that the writer does not accept (PEWORK-2300)', () => {
  it.each(DRAGS)('%s: an accepted release moves the layer and its handles', async (_name, from, to, asked) => {
    await mount();
    const entries = live().store.history.length;

    await press(...from);
    await move(...to);
    await release(...to);

    expect(box()).toMatchObject(asked);
    expect(live().store.history).toHaveLength(entries + 1);
    expect(await cursorAt(...rightEdge(asked))).toBe('ew-resize');
  });

  it.each(DRAGS)('%s: the writer refuses a release while the page is held', async (_name, from, to) => {
    await mount();
    const entries = live().store.history.length;

    await press(...from);
    await move(...to);
    expect(isDocumentGestureOpen()).toBe(true);
    await releaseWhilePageHeld(...to);

    expect(box()).toMatchObject(BOX);
    expect(live().store.history).toHaveLength(entries);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  // Expected to fail: the release handler returns a promise, which the rectangle hook takes as acceptance, so the
  // handles and hit test stay where the refused drag ended.
  it.fails.each(DRAGS)('%s: the handles stay with the layer after a refusal', async (_name, from, to) => {
    await mount();

    await press(...from);
    await move(...to);
    await releaseWhilePageHeld(...to);

    expect(await cursorAt(...rightEdge(BOX))).toBe('ew-resize');
  });

  // Expected to fail with the one above: the next drag is measured from the frame the hook wrongly adopted.
  it.fails.each(DRAGS)('%s: the next drag after a refusal starts from the layer', async (_name, from, to, asked) => {
    await mount();

    await press(...from);
    await move(...to);
    await releaseWhilePageHeld(...to);
    await press(...from);
    await move(...to);
    await release(...to);

    expect(box()).toMatchObject(asked);
  });
});
