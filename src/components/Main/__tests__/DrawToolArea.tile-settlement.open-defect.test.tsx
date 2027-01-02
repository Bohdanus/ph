/**
 * PEWORK-2413 witness: the Draw tool area drops its preview mask tiles whether or not they emptied.
 *
 * A selected Brush stroke keeps one coverage tile per 256px square it crosses. On release, cancel and unmount the
 * tiles are taken out of their map first and then given to `releaseCanvas`, which swallows what the assignments
 * throw and reads nothing back. A tile that will not empty is then held by nobody, the page is not told, and the
 * stroke goes on to commit a new layer.
 *
 * Mounted Store, tool settings, layer writer, selection writer and pointer hooks; the canvases are test doubles
 * whose setters are made to fail. No browser has been seen to refuse these assignments. Each `it.fails` states the
 * behaviour wanted and turns into an unexpected pass once it holds.
 */
import { act, fireEvent, render } from '@testing-library/react';
import { type RefObject, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import type { Selection } from '../../../contexts/general-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../../contexts/useSelectionHistory.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import * as drawTools from '../../../tools/draw.ts';
import { DrawToolArea } from '../DrawToolArea.tsx';

vi.mock('../../../hooks/useApp.ts', () => ({ useApp: () => ({ goToTool: vi.fn() }) }));
vi.mock('../../../hooks/useKeyboardEvents.tsx', () => ({ useKeyDownShortcut: vi.fn() }));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

/** Three 256px tiles wide. */
const DOC = { width: 600, height: 40 };
const TILES = 3;
const POINTER = 1;

type Side = 'width' | 'height';
type Mode = 'ignores' | 'throws on' | 'takes and then throws on';

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), selection: useSelectionHistory() };
}
const probe: { current: ReturnType<typeof useHarness> | null } = { current: null };
const live = () => probe.current!;
const overlay: RefObject<CanvasRenderingContext2D | null> = { current: null };

function Harness() {
  const value = useHarness();
  useLayoutEffect(() => {
    probe.current = value;
  });
  return (
    <CurrentToolProvider>
      {value.store.toolName ? <DrawToolArea className="area" overlayCtxRef={overlay} /> : null}
    </CurrentToolProvider>
  );
}

/** The tiles the preview built, and what makes one of them empty again. */
let tiles: OffscreenCanvas[] = [];
let heals = new Map<OffscreenCanvas, () => void>();
let spoiled: { tile: number; mode: Mode; sides: readonly Side[] } | null = null;

function spoil(canvas: OffscreenCanvas, mode: Mode, sides: readonly Side[]) {
  const restore = sides.map((side) => {
    const original = Object.getOwnPropertyDescriptor(canvas, side)!;
    let value = canvas[side];
    const write = (next: number) => (original.set ? original.set.call(canvas, next) : (value = next));
    Object.defineProperty(canvas, side, {
      configurable: true,
      get: () => (original.get ? (original.get.call(canvas) as number) : value),
      set: (next: number) => {
        if (next !== 0) return void write(next);
        if (mode === 'takes and then throws on') write(next);
        if (mode !== 'ignores') throw new Error(`the canvas refused its ${side}`);
      },
    });
    return () => {
      const now = canvas[side];
      Object.defineProperty(canvas, side, original);
      if (!original.set) Object.defineProperty(canvas, side, { ...original, value: now });
    };
  });
  heals.set(canvas, () => restore.forEach((heal) => heal()));
}

const frames = new Map<number, FrameRequestCallback>();
const runFrames = () =>
  act(async () => {
    const due = [...frames.values()];
    frames.clear();
    for (const frame of due) frame(0);
  });

function container() {
  const element = document.createElement('div');
  element.getBoundingClientRect = () => new DOMRect(0, 0, DOC.width, DOC.height);
  for (const [key, value] of Object.entries({
    clientLeft: 0,
    clientTop: 0,
    clientWidth: DOC.width,
    clientHeight: DOC.height,
    offsetWidth: DOC.width,
    offsetHeight: DOC.height,
  }))
    Object.defineProperty(element, key, { configurable: true, value });
  return element;
}

const everything = {
  id: 'everything',
  isActive: true,
  geometry: 'polygon',
  sourceTool: 'rectangular-selection',
  pos: { x: 0, y: 0, ...DOC },
  points: [
    [
      { x: 0, y: 0 },
      { x: DOC.width, y: 0 },
      { x: DOC.width, y: DOC.height },
      { x: 0, y: DOC.height },
    ],
  ],
} as Selection;

async function mount() {
  const view = render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  act(() => {
    live().store.containerRef.current = container();
    const canvas = () => Object.assign(document.createElement('canvas'), DOC);
    live().store.toolOverlayRef.current = canvas();
    live().store.rectOverlayRef.current = canvas();
    overlay.current = canvas().getContext('2d')!;
    // The shared pixel double records no transform read-back, which the tile clip asks for; the overlay is unscaled.
    Object.assign(overlay.current, { getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) });
  });
  act(() => {
    live().layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: { ...DOC } }, true);
  });
  act(() => void live().selection.commitSelection(everything, 'create'));
  act(() => void live().dispatch({ type: 'SET_TOOL_NAME', payload: 'brush' }));
  Object.assign(surface(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  await act(async () => {});
  return view;
}

const surface = () => document.querySelector('.area') as HTMLElement;
const at = (x: number) => ({ button: 0, buttons: 1, pointerId: POINTER, clientX: x, clientY: 20 });
const press = () => act(async () => void fireEvent.pointerDown(surface(), at(10)));
/** A move across all three tiles, and the queued preview frame. */
const move = async () => {
  await act(async () => void fireEvent.pointerMove(surface(), at(590)));
  await runFrames();
};
const release = () => act(async () => void fireEvent.pointerUp(surface(), at(590)));
const cancel = () => act(async () => void fireEvent.pointerCancel(surface(), at(590)));
const layers = () => Object.keys(live().store.getCurrentState().layers).length;
const history = () => live().store.getCurrentState().history.length;
const whole = (tile: OffscreenCanvas) => tile.width > 0 || tile.height > 0;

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
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    next += 1;
    frames.set(next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void frames.delete(id));
  frames.clear();
  tiles = [];
  heals = new Map();
  spoiled = null;
  const make = drawTools.createSelectionMaskCanvas;
  vi.spyOn(drawTools, 'createSelectionMaskCanvas').mockImplementation((...args) => {
    const tile = make(...args);
    if (spoiled?.tile === tiles.length) spoil(tile, spoiled.mode, spoiled.sides);
    tiles.push(tile);
    return tile;
  });
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
});
afterEach(() => {
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The same tile is owed, nothing heavy is admitted beside it, and once it behaves one retry empties it. */
function expectOwedUntilRetried(owed: OffscreenCanvas) {
  const page = pageView();
  expect(page.retirementStarted(owed)).toBe(true);
  expect(page.holdHeavy('the next producer')).toBeNull();
  heals.get(owed)!();
  expect(page.retryUnsettledMemory()).toBe(false);
  expect([owed.width, owed.height]).toEqual([0, 0]);
}

describe('a selected stroke whose tiles empty', () => {
  it('control: builds three tiles, commits one layer and empties every tile', async () => {
    await mount();
    const before = { layers: layers(), history: history() };

    await press();
    await move();
    expect(tiles).toHaveLength(TILES);
    await release();

    expect({ layers: layers(), history: history() }).toEqual({
      layers: before.layers + 1,
      history: before.history + 1,
    });
    expect(tiles.filter(whole)).toEqual([]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.each([
    ['cancelled', () => cancel()],
    ['unmounted', (view: ReturnType<typeof render>) => act(() => view.unmount())],
  ])('control: one that is %s empties every tile and commits nothing', async (_, end) => {
    const view = await mount();
    const before = history();

    await press();
    await move();
    await end(view);

    expect(history()).toBe(before);
    expect(tiles).toHaveLength(TILES);
    expect(tiles.filter(whole)).toEqual([]);
  });
});

const ENDS: [string, (view: ReturnType<typeof render>) => unknown][] = [
  ['released', () => release()],
  ['cancelled', () => cancel()],
  ['unmounted', (view) => act(() => view.unmount())],
];

describe.each(['ignores', 'throws on'] as const)('a tile that %s an emptying', (mode) => {
  describe.each([
    ['width', ['width']],
    ['height', ['height']],
    ['width and height', ['width', 'height']],
  ] as const)('of its %s', (_, sides) => {
    describe.each(ENDS)('when the stroke is %s', (_end, end) => {
      async function ended() {
        spoiled = { tile: 1, mode, sides };
        const view = await mount();
        const before = history();
        await press();
        await move();
        await end(view);
        return { before, owed: tiles[1]! };
      }

      it('control: stays whole while the other tiles empty', async () => {
        const { owed } = await ended();

        expect(whole(owed)).toBe(true);
        expect([tiles[0]!, tiles[2]!].filter(whole)).toEqual([]);
      });

      it.fails('is owed to the page until retried', async () => {
        const { owed } = await ended();

        expectOwedUntilRetried(owed);
      });
    });

    it.fails('stops the release before anything is committed', async () => {
      spoiled = { tile: 1, mode, sides };
      await mount();
      const before = history();

      await press();
      await move();
      await release();

      expect(history()).toBe(before);
    });
  });

  it('control: a second selected stroke builds its tiles beside the one still held', async () => {
    spoiled = { tile: 1, mode, sides: ['width', 'height'] };
    await mount();
    await press();
    await move();
    await release();

    await press();
    await move();

    expect(whole(tiles[1]!)).toBe(true);
    expect(tiles).toHaveLength(TILES * 2);
  });

  it.fails('gets no new tile while one is still held', async () => {
    spoiled = { tile: 1, mode, sides: ['width', 'height'] };
    await mount();
    await press();
    await move();
    await release();

    await press();
    await move();

    expect(tiles).toHaveLength(TILES);
  });
});

describe.each(['width', 'height'] as const)('a tile that takes its %s and then throws', (side) => {
  it('control: leaves nothing held', async () => {
    spoiled = { tile: 1, mode: 'takes and then throws on', sides: [side] };
    await mount();

    await press();
    await move();
    await release();

    expect(tiles[1]![side]).toBe(0);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});
