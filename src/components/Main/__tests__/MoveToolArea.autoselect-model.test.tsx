// Goes next to MoveToolArea.autoselect.test.tsx (src/components/Main/__tests__/). No registration needed:
// it lives under src/, not scripts/__tests__.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { PixelContext } from '../../../__tests__/fixtures/pixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos } from '../../../contexts/general-types.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import { HIDE_LAYER_ACTION, LOCK_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import Reposition from '../../ToolbarsRight/Move/Reposition.tsx';
import { MoveToolArea } from '../MoveToolArea.tsx';

// The real store, tool settings, layer writer, hit tests and useRect. Only the outline is observed.
const ants = vi.hoisted(() => ({ draw: vi.fn(), clear: vi.fn() }));
vi.mock('../../../hooks/useAnts.ts', () => ({ useMarchingAnts: () => ants }));
// A double-click asks which layer to edit as text; the answer is observed, and the switch to the Text tool
// is refused so that nothing else happens.
const textEdit = vi.hoisted(() => ({
  target: vi.fn((..._args: unknown[]) => null as unknown),
  goToTool: vi.fn((..._args: unknown[]) => false as boolean),
}));
vi.mock('../../../contexts/text-layer-edit.ts', () => ({ textLayerEditTarget: textEdit.target }));
vi.mock('../../../hooks/useApp.ts', () => ({ useApp: () => ({ goToTool: textEdit.goToTool }) }));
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
const activeName = (): Name | null => NAMES.find((name) => ids[name] === live().store.activeLayerId) ?? null;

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

// ---- a pure model of what the Move tool does, from the card's rules, independent of production code ----

type Mods = { ctrl: boolean; meta: boolean; alt: boolean; shift: boolean };
type Model = {
  autoSelect: boolean;
  isMac: boolean;
  active: Name | null;
  pos: Record<Name, Pos>;
};

const boxHas = (pos: Pos, x: number, y: number) =>
  x >= pos.x && x <= pos.x + pos.width && y >= pos.y && y <= pos.y + pos.height;
const hasPixel = (model: Model, name: Name, x: number, y: number) => {
  const { pixels, hidden } = SCENE[name];
  if (hidden || !boxHas(model.pos[name], x, y)) return false;
  // Text with no raster is drawn from its source, so its whole box answers as a pixel.
  return pixels !== 'left4' || x - model.pos[name].x < 4;
};
const isMovable = (name: Name | null) => !!name && name !== 'bg' && !SCENE[name].locked && !SCENE[name].hidden;

/** What a press (and a hover) resolves to. */
function resolve(model: Model, x: number, y: number, mods: Mods) {
  const inverted = model.isMac ? mods.meta : mods.ctrl;
  const isAuto = model.autoSelect !== inverted;
  const top = [...NAMES].reverse();
  let pixel: Name | null = null;
  if (isAuto)
    for (const name of top) {
      if (hasPixel(model, name, x, y)) {
        pixel = name === 'bg' ? null : name;
        break;
      }
    }
  const box =
    isAuto && pixel === null ? (top.find((n) => !SCENE[n].hidden && boxHas(model.pos[n], x, y)) ?? null) : null;
  const target = isAuto ? (pixel ?? box) : model.active;
  const refused = target ? !isMovable(target) : !isAuto;
  const ignoreInside = pixel !== null && pixel !== model.active;
  const insideActive =
    isMovable(model.active) &&
    x > model.pos[model.active!].x &&
    x < model.pos[model.active!].x + model.pos[model.active!].width &&
    y > model.pos[model.active!].y &&
    y < model.pos[model.active!].y + model.pos[model.active!].height;
  // Inside the active box, and no other layer's pixel there: the press drags the active layer.
  const dragsActiveByBox = insideActive && !ignoreInside;
  return { target, refused, isAuto, dragsActiveByBox, inverted };
}

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fire = (
  type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel' | 'pointerLeave' | 'lostPointerCapture',
  x: number,
  y: number,
  mods: Partial<Mods>,
  buttons = 1
) =>
  act(async () => {
    fireEvent[type](area(), {
      button: 0,
      buttons,
      pointerId: 1,
      clientX: x * ZOOM,
      clientY: y * ZOOM,
      ctrlKey: !!mods.ctrl,
      metaKey: !!mods.meta,
      altKey: !!mods.alt,
      shiftKey: !!mods.shift,
    });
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
  textEdit.target.mockReset().mockReturnValue(null);
  textEdit.goToTool.mockReset().mockReturnValue(false);
  resetDocumentGestures();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The layer the last hover outlined, or null when it was cleared since. */
const outlined = (): Name | null => {
  const drawn = ants.draw.mock.invocationCallOrder.at(-1) ?? 0;
  if (drawn < (ants.clear.mock.invocationCallOrder.at(-1) ?? 0)) return null;
  const { id } = ants.draw.mock.lastCall![0] as Layer;
  return NAMES.find((name) => ids[name] === id) ?? null;
};

/** What a hover over (x, y) shows: the outline and whether the cursor refuses. A press inside the active box is a handle. */
function hoverExpectation(model: Model, x: number, y: number, mods: Mods) {
  const expected = resolve(model, x, y, mods);
  const outline =
    expected.isAuto && !expected.dragsActiveByBox && expected.target && expected.target !== 'bg'
      ? expected.target
      : null;
  return { expected, outline, refuses: expected.dragsActiveByBox ? null : expected.refused };
}

const keyEvent = (type: 'keyDown' | 'keyUp', key: 'Control' | 'Meta', mods: Mods) =>
  act(
    () =>
      void fireEvent[type](window, {
        key,
        ctrlKey: mods.ctrl,
        metaKey: mods.meta,
        altKey: mods.alt,
        shiftKey: mods.shift,
      })
  );

const seen = new Set<string>();

describe('Move tool Auto-Select against a pure model', () => {
  it.each([
    [1, true],
    [2, false],
    [3, true],
    [4, false],
    [5, true],
    [6, false],
  ])('seed %i (Mac: %s): target, history, cursor and outline of 70 random gestures', async (seed, isMac) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(isMac ? 'MacIntel' : 'Win32');
    await mount();
    const next = rng(seed);
    const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)];
    const model: Model = {
      autoSelect: true,
      isMac,
      active: activeName(),
      pos: Object.fromEntries(NAMES.map((name) => [name, { ...layerOf(name).pos }])) as Record<Name, Pos>,
    };
    const log: string[] = [];
    const tail = () => log.slice(-4).join(' | ');
    for (let step = 0; step < 70; step += 1) {
      const roll = next();
      if (roll < 0.1) {
        model.autoSelect = !model.autoSelect;
        await act(async () => fireEvent.click(screen.getByRole('checkbox', { name: 'Auto-Select' })));
        log.push(`toggle -> ${model.autoSelect}`);
        continue;
      }
      if (roll < 0.2) {
        const name = pick([...NAMES, null] as const);
        act(() => live().layers.setActiveLayer(name && ids[name]));
        model.active = name;
        log.push(`activate ${name}`);
        continue;
      }
      const x = Math.floor(next() * DOC.width) + 0.5;
      const y = Math.floor(next() * DOC.height) + 0.5;
      const mods: Mods = { ctrl: next() < 0.25, meta: next() < 0.25, alt: next() < 0.1, shift: next() < 0.1 };
      const box = isMovable(model.active) ? model.pos[model.active!] : null;
      // Keep clear of the resize and rotate zones: they are useRect's, not this change's.
      const nearEdge =
        box &&
        x > box.x - 1.5 &&
        x < box.x + box.width + 1.5 &&
        y > box.y - 1.5 &&
        y < box.y + box.height + 1.5 &&
        !(x > box.x + 1.5 && x < box.x + box.width - 1.5 && y > box.y + 1.5 && y < box.y + box.height - 1.5);
      if (nearEdge) continue;
      const historyBefore = live().store.history.length;
      const hover = hoverExpectation(model, x, y, mods);
      const where = `${seed}/${step} @${x},${y} ${
        Object.entries(mods)
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join('+') || '-'
      } auto=${model.autoSelect} active=${model.active}`;

      // Hover first: the cursor and the outline are the press's answer.
      await fire('pointerMove', x, y, mods, 0);
      if (hover.refuses !== null)
        expect(area().style.cursor === 'not-allowed', `hover cursor ${where}`).toBe(hover.refuses);
      else expect(area().style.cursor, `hover cursor ${where}`).not.toBe('not-allowed');
      expect(outlined(), `hover outline ${where}`).toBe(hover.outline);

      // Cmd / Ctrl changes what a press would take while the pointer rests.
      if (next() < 0.3) {
        const key = pick(['Control', 'Meta'] as const);
        const down = next() < 0.5;
        const after: Mods = { ...mods, [key === 'Control' ? 'ctrl' : 'meta']: down };
        await keyEvent(down ? 'keyDown' : 'keyUp', key, after);
        const resting = hoverExpectation(model, x, y, after);
        if (resting.refuses !== null)
          expect(area().style.cursor === 'not-allowed', `key cursor ${where} ${key} ${down}`).toBe(resting.refuses);
        expect(outlined(), `key outline ${where} ${key} ${down}`).toBe(resting.outline);
        Object.assign(mods, after);
        const refreshed = hoverExpectation(model, x, y, mods);
        hover.expected = refreshed.expected;
      }

      const dx = Math.floor(next() * 5) - 2;
      const dy = Math.floor(next() * 5) - 2;
      const gesture = pick(['drag', 'click', 'cancel', 'flip'] as const);
      const secondary = isMac && mods.ctrl;
      const expected = resolve(model, x, y, mods);
      await fire('pointerDown', x, y, mods);
      if (!secondary && expected.refused && !expected.dragsActiveByBox)
        expect(area().style.cursor, `press cursor ${where}`).toBe('not-allowed');
      if (gesture !== 'click')
        await fire(
          'pointerMove',
          x + dx,
          y + dy,
          gesture === 'flip' ? { ...mods, ctrl: !mods.ctrl, meta: !mods.meta } : mods
        );
      const upAt = gesture === 'click' ? { x, y } : { x: x + dx, y: y + dy };
      const upMods: Mods = gesture === 'flip' ? { ctrl: false, meta: false, alt: false, shift: false } : mods;
      if (gesture === 'cancel') await fire('pointerCancel', upAt.x, upAt.y, mods);
      else await fire('pointerUp', upAt.x, upAt.y, upMods, 0);

      if (secondary) log.push(`secondary click ${where}`);
      else {
        const startsInteraction = !expected.refused || expected.dragsActiveByBox;
        const mover = expected.dragsActiveByBox ? model.active : expected.target;
        if (!expected.dragsActiveByBox) model.active = expected.target;
        const moved =
          (gesture === 'drag' || gesture === 'flip') &&
          (dx !== 0 || dy !== 0) &&
          startsInteraction &&
          !!mover &&
          isMovable(mover);
        if (moved)
          model.pos[mover!] = { ...model.pos[mover!], x: model.pos[mover!].x + dx, y: model.pos[mover!].y + dy };
        log.push(`${gesture} d${dx},${dy} ${where} -> active=${model.active} moved=${moved}`);
        expect(live().store.history.length - historyBefore, `history ${tail()}`).toBe(moved ? 1 : 0);
        seen.add(
          [
            expected.isAuto ? 'auto' : 'manual',
            expected.target ?? 'nothing',
            expected.refused ? 'refused' : 'movable',
            expected.dragsActiveByBox ? 'inside' : 'outside',
            moved ? gesture : gesture === 'cancel' ? 'cancel' : 'still',
          ].join('/')
        );
        if (gesture !== 'cancel') {
          // At release the cursor is the hover answer for what is under the pointer now, unless a layer was taken.
          const release = resolve(model, upAt.x, upAt.y, upMods);
          expect(area().style.cursor === 'not-allowed', `release cursor ${tail()}`).toBe(
            !startsInteraction && release.refused
          );
        }
      }
      dropRaster('txt');
      expect(activeName(), `active ${tail()}`).toBe(model.active);
      for (const name of NAMES)
        expect({ x: layerOf(name).pos.x, y: layerOf(name).pos.y }, `pos of ${name} ${tail()}`).toEqual({
          x: model.pos[name].x,
          y: model.pos[name].y,
        });
      expect(isDocumentGestureOpen(), `claim released ${tail()}`).toBe(false);
      expect(lastSavedSettings.reposition.autoSelect, `option ${tail()}`).toBe(model.autoSelect);
    }
  });

  it('reached every kind of target, both settings, refusals, and the box-versus-pixel split', () => {
    const kinds = new Set([...seen].map((entry) => entry.split('/').slice(0, 4).join('/')));
    for (const wanted of [
      'auto/low/movable/outside',
      'auto/top/movable/outside',
      'auto/top/movable/inside',
      'auto/txt/movable/outside',
      'auto/lock/refused/outside',
      'auto/bg/refused/outside',
      'manual/top/movable/outside',
      'manual/low/movable/outside',
    ])
      expect([...kinds].sort(), wanted).toContain(wanted);
    // And the gestures themselves: a layer moved, and a drag that was cancelled.
    expect([...seen].some((entry) => entry.endsWith('/drag'))).toBe(true);
    expect([...seen].some((entry) => entry.endsWith('/cancel'))).toBe(true);
  });
});

describe('Move tool Auto-Select: every setting, modifier and target', () => {
  const MODIFIERS: [string, Partial<Mods>][] = [
    ['none', {}],
    ['Ctrl', { ctrl: true }],
    ['Cmd', { meta: true }],
    ['Ctrl+Cmd', { ctrl: true, meta: true }],
    ['Alt', { alt: true }],
    ['Shift', { shift: true }],
  ];
  // One document pixel centre for each kind of thing a press can land on, clear of the active layer's handles.
  const TARGETS: [string, number, number][] = [
    ['an opaque pixel of the top layer', 6.5, 15.5],
    ['a transparent pixel of the top layer over a lower layer', 20.5, 15.5],
    ['a transparent pixel of the top layer over the bare Background', 15.5, 8.5],
    ['the bare Background', 36.5, 28.5],
    ['a locked layer', 33.5, 3.5],
    ['where a hidden layer is', 4.5, 26.5],
    ['a text layer with no raster', 33.5, 23.5],
  ];

  it.each([true, false])('a click on each target, for each modifier, option on or off (Mac: %s)', async (isMac) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(isMac ? 'MacIntel' : 'Win32');
    await mount();
    const historyBefore = live().store.history;
    for (const autoSelect of [true, false]) {
      const checkbox = screen.getByRole('checkbox', { name: 'Auto-Select' }) as HTMLInputElement;
      if (checkbox.checked !== autoSelect) await act(async () => fireEvent.click(checkbox));
      for (const startsOn of ['top', null] as const) {
        for (const [modName, modifier] of MODIFIERS) {
          for (const [targetName, x, y] of TARGETS) {
            const mods: Mods = { ctrl: false, meta: false, alt: false, shift: false, ...modifier };
            const model: Model = {
              autoSelect,
              isMac,
              active: startsOn,
              pos: Object.fromEntries(NAMES.map((name) => [name, { ...SCENE[name].pos } as Pos])) as Record<Name, Pos>,
            };
            model.pos.bg = { x: 0, y: 0, ...DOC };
            const where = `${isMac ? 'Mac' : 'PC'} auto=${autoSelect} from ${startsOn} ${modName} on ${targetName}`;
            const expected = resolve(model, x, y, mods);
            const hover = hoverExpectation(model, x, y, mods);
            act(() => live().layers.setActiveLayer(startsOn && ids[startsOn]));
            await fire('pointerMove', x, y, mods, 0);
            expect(outlined(), `outline ${where}`).toBe(hover.outline);
            if (hover.refuses !== null)
              expect(area().style.cursor === 'not-allowed', `cursor ${where}`).toBe(hover.refuses);
            await fire('pointerDown', x, y, mods);
            await fire('pointerUp', x, y, mods, 0);
            const secondary = isMac && mods.ctrl;
            const after = secondary || expected.dragsActiveByBox ? startsOn : expected.target;
            expect(activeName(), where).toBe(after);
            expect(live().store.history, `no entry for a click: ${where}`).toBe(historyBefore);
            expect(isDocumentGestureOpen(), `claim ${where}`).toBe(false);
            expect(lastSavedSettings.reposition.autoSelect, `option kept ${where}`).toBe(autoSelect);
          }
        }
      }
    }
  });
});

describe('Move tool Auto-Select: what a press and a hover must leave alone', () => {
  const press = async (x: number, y: number, dx: number, dy: number) => {
    await fire('pointerDown', x, y, {});
    await fire('pointerMove', x + dx, y + dy, {});
    await fire('pointerUp', x + dx, y + dy, {}, 0);
  };
  const positions = () => Object.fromEntries(NAMES.map((name) => [name, { ...layerOf(name).pos }]));

  it.each([true, false])(
    'a hidden active layer is neither dragged nor selected, Auto-Select %s',
    async (autoSelect) => {
      await mount();
      if (!autoSelect) await act(async () => fireEvent.click(screen.getByRole('checkbox', { name: 'Auto-Select' })));
      act(() => live().layers.updateLayer(ids.top, { visible: false }, HIDE_LAYER_ACTION));
      act(() => live().layers.setActiveLayer(ids.top));
      const before = positions();
      // Inside the hidden layer's box, where a lower layer has pixels: only that layer may move.
      await fire('pointerDown', 20.5, 15.5, {});
      // Auto-Select off: the press is refused at once, and no drag handle of a hidden layer takes it.
      if (!autoSelect) expect(area().style.cursor).toBe('not-allowed');
      await fire('pointerMove', 23.5, 17.5, {});
      await fire('pointerUp', 23.5, 17.5, {}, 0);
      expect(layerOf('top').pos).toEqual(before.top);
      if (autoSelect) {
        expect([activeName(), layerOf('low').pos.x, layerOf('low').pos.y]).toEqual(['low', 13, 12]);
      } else {
        expect(positions()).toEqual(before);
        expect(activeName()).toBe('top');
      }
      // Inside it again, where only the Background is: nothing moves and nothing is dragged out of the hidden layer.
      const { history } = live().store;
      const afterFirst = positions();
      await press(6.5, 15.5, 3, 2);
      expect(positions()).toEqual(afterFirst);
      expect(live().store.history).toBe(history);
      expect(activeName()).toBe(autoSelect ? 'bg' : 'top');
    }
  );

  it('clears the outline of the layer last hovered when the pointer reaches a handle of the active layer', async () => {
    await mount();
    act(() => live().layers.setActiveLayer(ids.top));
    await fire('pointerMove', 20.5, 15.5, {}, 0);
    expect(outlined()).toBe('low');
    // The right edge of the active layer, which is also over the lower layer.
    await fire('pointerMove', 25, 15.5, {}, 0);
    expect(outlined()).toBeNull();
    expect(area().style.cursor).not.toBe('not-allowed');
  });

  it('records no history entry and does not mark the document changed when the option is switched', async () => {
    await mount();
    act(() => live().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));
    const { history, layers, durableDocument } = live().store;
    const checkbox = screen.getByRole('checkbox', { name: 'Auto-Select' });
    await act(async () => fireEvent.click(checkbox));
    await act(async () => fireEvent.click(checkbox));
    await act(async () => fireEvent.click(checkbox));
    expect(lastSavedSettings.reposition.autoSelect).toBe(false);
    expect(live().store.hasUnsavedChanges).toBe(false);
    expect(live().store.history).toBe(history);
    expect(live().store.layers).toBe(layers);
    expect(live().store.durableDocument).toBe(durableDocument);
  });

  it.each(['pointerCancel', 'lostPointerCapture'] as const)('rolls back a whole-layer drag on %s', async (end) => {
    await mount();
    const { history } = live().store;
    const before = positions();
    await fire('pointerDown', 6.5, 15.5, {});
    await fire('pointerMove', 9.5, 17.5, {});
    await waitFor(() => expect(live().store.previewLayers.current[ids.top]).toBeDefined());

    await act(async () => void fireEvent[end](area(), { pointerId: 99 }));
    expect(isDocumentGestureOpen()).toBe(true);
    expect(live().store.previewLayers.current[ids.top]).toBeDefined();

    const previewLayers = live().store.previewLayers;
    const previews = previewLayers.current;
    const publishPreview = vi.fn(Reflect.set);
    previewLayers.current = new Proxy<typeof previews>(previews, { set: publishPreview });
    try {
      await fire(end, 9.5, 17.5, {});
    } finally {
      previewLayers.current = previews;
    }
    expect(publishPreview).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(live().store.previewLayers.current[ids.top]).toBeUndefined();
    await fire('pointerUp', 9.5, 17.5, {}, 0);
    expect(positions()).toEqual(before);
    expect(live().store.history).toBe(history);
    expect(area().style.cursor).not.toBe('not-allowed');

    await press(6.5, 15.5, 2, 0);
    await fire('lostPointerCapture', 8.5, 15.5, {}, 0);
    expect(layerOf('top').pos.x).toBe(7);
    expect(live().store.history).toHaveLength(history.length + 1);
  });

  it('abandons a drag when the pointer leaves the canvas, with no entry and no stuck claim', async () => {
    await mount();
    const { history } = live().store;
    const before = positions();
    await fire('pointerDown', 6.5, 15.5, {});
    await fire('pointerMove', 9.5, 17.5, {});
    await act(async () => void fireEvent.pointerLeave(area(), { pointerId: 1, clientX: 95, clientY: 175 }));
    expect(positions()).toEqual(before);
    expect(live().store.history).toBe(history);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  // PEWORK-1877: a press whose capture is refused never gets its pointer-up, so nothing may be taken for it.
  it.each(['capture', 'viewport'])(
    'takes nothing for a press refused for its %s, and drags on the next one',
    async (why) => {
      await mount();
      act(() => live().layers.setActiveLayer(ids.lock));
      const { history, containerRef } = live().store;
      const before = positions();
      const rect = containerRef.current!.getBoundingClientRect;
      if (why === 'capture')
        vi.mocked(area().setPointerCapture).mockImplementationOnce(() => {
          throw new DOMException('gone', 'NotFoundError');
        });
      else containerRef.current!.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);

      await fire('pointerDown', 6.5, 15.5, {});
      containerRef.current!.getBoundingClientRect = rect;
      await fire('pointerUp', 6.5, 15.5, {}, 0);

      expect(activeName()).toBe('lock');
      expect(isDocumentGestureOpen()).toBe(false);
      expect(live().store.history).toBe(history);
      expect(positions()).toEqual(before);

      await fire('pointerDown', 6.5, 15.5, {});
      await fire('pointerMove', 9.5, 17.5, {});
      await fire('pointerUp', 9.5, 17.5, {}, 0);

      expect(activeName()).toBe('top');
      expect(isDocumentGestureOpen()).toBe(false);
      expect(live().store.history).toHaveLength(history.length + 1);
    }
  );

  it('clears the preview and claim if the rectangle overlay throws during capture loss', async () => {
    await mount();
    const { history, rectOverlayRef } = live().store;
    await fire('pointerDown', 6.5, 15.5, {});
    await fire('pointerMove', 9.5, 17.5, {});
    await waitFor(() => expect(live().store.previewLayers.current[ids.top]).toBeDefined());

    const failure = new Error('rectangle overlay unavailable');
    const errors: unknown[] = [];
    const recordOverlayError = (event: ErrorEvent) => {
      if (event.error !== failure) return;
      event.preventDefault();
      errors.push(event.error);
    };
    vi.spyOn(rectOverlayRef.current!, 'getContext').mockImplementationOnce(() => {
      throw failure;
    });
    window.addEventListener('error', recordOverlayError);
    try {
      await fire('lostPointerCapture', 9.5, 17.5, {});
    } finally {
      window.removeEventListener('error', recordOverlayError);
    }

    expect(errors).toEqual([failure]);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(live().store.previewLayers.current[ids.top]).toBeUndefined();
    expect(live().store.history).toBe(history);
  });
});

describe('Move tool Auto-Select: what a pointer event costs', () => {
  it('reads at most one pixel per layer under the pointer on a hover or a press, and none while a drag is in flight', async () => {
    await mount();
    // The one 1x1 probe surface is built by the first read of the file, so watch every context's reads.
    const reads = vi.spyOn(PixelContext.prototype, 'getImageData');
    const readsFor = async (action: () => Promise<void>) => {
      reads.mockClear();
      await action();
      return reads.mock.calls.length;
    };

    // The transparent part of top over low: top is read (clear), then low (opaque) ends the walk.
    expect(await readsFor(() => fire('pointerMove', 20.5, 15.5, {}, 0))).toBe(2);
    // Over bare Background only the Background's box holds the point, and it is read once.
    expect(await readsFor(() => fire('pointerMove', 36.5, 28.5, {}, 0))).toBe(1);

    // A press on an opaque pixel of top reads once, like a hover; the moves of a drag in flight read nothing.
    expect(await readsFor(() => fire('pointerDown', 6.5, 15.5, {}))).toBe(1);
    expect(
      await readsFor(async () => {
        for (let step = 1; step <= 5; step += 1) await fire('pointerMove', 6.5 + step, 15.5, {});
      })
    ).toBe(0);
    await fire('pointerUp', 11.5, 15.5, {}, 0);
  });
});

describe('Move tool Auto-Select: off, it never reads a pixel', () => {
  it('reads nothing on a hover, a press or a drag while the option is off, or while the modifier turns it off', async () => {
    await mount();
    const reads = vi.spyOn(PixelContext.prototype, 'getImageData');
    // On, with the modifier held, it is off for this event.
    reads.mockClear();
    await fire('pointerMove', 20.5, 15.5, { ctrl: true }, 0);
    expect(reads).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('checkbox', { name: 'Auto-Select' })));
    reads.mockClear();
    await fire('pointerMove', 20.5, 15.5, {}, 0);
    await fire('pointerDown', 20.5, 15.5, {});
    await fire('pointerMove', 22.5, 15.5, {});
    await fire('pointerUp', 22.5, 15.5, {}, 0);
    expect(reads).not.toHaveBeenCalled();
    // And on again, with the modifier: it reads.
    await fire('pointerMove', 20.5, 15.5, { ctrl: true }, 0);
    expect(reads).toHaveBeenCalled();
  });
});

describe('Move tool Auto-Select: a document frame that does not start at the origin', () => {
  it('picks and drags by document position, not canvas position, after the document was cropped', async () => {
    await mount();
    act(() => void live().layers.applyDocumentCrop({ x1: 4, y1: 3, x2: 44, y2: 33 }));
    expect(live().store.documentFrame).toMatchObject({ x: 4, y: 3 });
    const frame = live().store.documentFrame;
    // The pointer is placed in canvas units; the layers live in document units, 4 and 3 further on.
    const press = async (docX: number, docY: number, dx: number, dy: number) => {
      await fire('pointerDown', docX - frame.x, docY - frame.y, {});
      await fire('pointerMove', docX - frame.x + dx, docY - frame.y + dy, {});
      await fire('pointerUp', docX - frame.x + dx, docY - frame.y + dy, {}, 0);
    };

    // Document (12.5, 15.5): the transparent part of top over low. A canvas-space mix-up would land at
    // document (8.5, 12.5), inside the opaque left columns of top, and move that layer.
    await press(12.5, 15.5, 2, 1);
    expect([activeName(), layerOf('low').pos.x, layerOf('low').pos.y, layerOf('top').pos.x]).toEqual([
      'low',
      12,
      11,
      5,
    ]);

    // Document (7.5, 15.5) is an opaque column of top, where low (now at x 12..32) has nothing.
    await press(7.5, 15.5, 1, 0);
    expect([activeName(), layerOf('top').pos.x, layerOf('low').pos.x]).toEqual(['top', 6, 12]);

    // Hover shows the outline of the layer under the document point, and clears it over bare Background.
    await fire('pointerMove', 20 - frame.x, 15 - frame.y, {}, 0);
    expect(outlined()).toBe('low');
  });
});

describe('Move tool Auto-Select: the active layer wins its own handles, and Auto-Select off drags it from anywhere', () => {
  const dragFrom = async (x: number, y: number, dx: number, dy: number) => {
    await fire('pointerDown', x, y, {});
    await fire('pointerMove', x + dx, y + dy, {});
    await fire('pointerUp', x + dx, y + dy, {}, 0);
  };
  const activate = (name: Name) => act(() => void live().layers.setActiveLayer(ids[name]));

  it('keeps the resize handle of the active layer where another layer has a pixel under it', async () => {
    await mount();
    activate('top');
    // The middle of top's right edge, over low: top is transparent there at the edge, low is opaque.
    await fire('pointerMove', 25, 15, {}, 0);
    expect(area().style.cursor).toBe('ew-resize');
    expect(outlined()).toBeNull();
    const lowBefore = { ...layerOf('low').pos };
    await dragFrom(25, 15, 3, 0);
    expect(layerOf('top').pos).toMatchObject({ x: 5, width: 23 });
    expect(layerOf('low').pos).toEqual(lowBefore);
    expect(activeName()).toBe('top');
  });

  it('moves the active layer when the press is inside its box over another layer, with Auto-Select off', async () => {
    await mount();
    await act(async () => fireEvent.click(screen.getByRole('checkbox', { name: 'Auto-Select' })));
    activate('top');
    const lowBefore = { ...layerOf('low').pos };
    // Inside top's box, where top is transparent and low is opaque.
    await fire('pointerMove', 15.5, 15.5, {}, 0);
    expect(area().style.cursor).not.toBe('not-allowed');
    expect(outlined()).toBeNull();
    await dragFrom(15.5, 15.5, 3, 2);
    expect(layerOf('top').pos).toMatchObject({ x: 8, y: 7, width: 20, height: 20 });
    expect(layerOf('low').pos).toEqual(lowBefore);
    expect(activeName()).toBe('top');
  });

  it('does not redraw a stale hover when a modifier key changes after a drag, until the pointer moves again', async () => {
    await mount();
    await fire('pointerMove', 20.5, 15.5, {}, 0);
    await dragFrom(6.5, 15.5, 2, 0);
    ants.draw.mockClear();
    ants.clear.mockClear();
    await keyEvent('keyDown', 'Control', { ctrl: true, meta: false, alt: false, shift: false });
    expect(ants.draw).not.toHaveBeenCalled();
    expect(ants.clear).not.toHaveBeenCalled();
  });

  describe('a double-click looks for text by box, not by pixel', () => {
    const doubleClick = async (x: number, y: number, mods: Partial<Mods> = {}) => {
      textEdit.target.mockClear();
      textEdit.goToTool.mockClear();
      await act(async () => {
        fireEvent.doubleClick(area(), {
          clientX: x * ZOOM,
          clientY: y * ZOOM,
          ctrlKey: !!mods.ctrl,
          metaKey: !!mods.meta,
        });
      });
      const asked = textEdit.target.mock.calls.at(-1)?.[0] as Layer | undefined;
      return NAMES.find((name) => ids[name] === asked?.id) ?? null;
    };

    it.each([
      // Auto-Select on: the topmost box that holds the point, even where its pixels are transparent.
      ['on', false, 'low', {}, { x: 12, y: 12 }, 'top'],
      ['on', false, 'low', {}, { x: 27, y: 12 }, 'low'],
      // Off: only the active layer answers.
      ['off', true, 'low', {}, { x: 12, y: 12 }, 'low'],
      ['off', true, 'low', {}, { x: 6, y: 6 }, null],
      // The modifier turns it the other way for this double-click.
      ['off with Ctrl', true, 'low', { ctrl: true }, { x: 6, y: 6 }, 'top'],
      ['on with Ctrl', false, 'low', { ctrl: true }, { x: 12, y: 12 }, 'low'],
      ['on with Ctrl', false, 'low', { ctrl: true }, { x: 6, y: 6 }, null],
      // Off and nothing active: there is no active layer to answer, and no other layer may.
      ['off', true, null, {}, { x: 12, y: 12 }, null],
    ] as const)(
      'Auto-Select %s, active %s, %j at %j asks about %s',
      async (_name, turnOff, active, mods, at, expected) => {
        await mount();
        if (turnOff) await act(async () => fireEvent.click(screen.getByRole('checkbox', { name: 'Auto-Select' })));
        act(() => void live().layers.setActiveLayer(active ? ids[active] : null));
        textEdit.target.mockImplementation((layer: unknown) => ({
          layerId: (layer as Layer).id,
          args: { toolName: 'text' },
        }));
        expect(await doubleClick(at.x, at.y, mods)).toBe(expected);
        expect(textEdit.goToTool).toHaveBeenCalledTimes(expected ? 1 : 0);
      }
    );
  });
});

describe('stale text double-click (PEWORK-2172)', () => {
  it('still starts editing an unchanged text target', async () => {
    await mount();
    const args = { ...defaultSettings.text, text: 'still editable', editingLayerId: ids.txt };
    textEdit.target.mockImplementation((layer: unknown) => ({ layerId: (layer as Layer).id, args }));
    textEdit.goToTool.mockReturnValue(true);
    await act(async () => {
      fireEvent.doubleClick(area(), { clientX: 33.5 * ZOOM, clientY: 23.5 * ZOOM });
      expect(live().store.currentArgs.current).toMatchObject(args);
    });
    expect(textEdit.goToTool).toHaveBeenCalledWith('text');
    expect(live().store.getCurrentState().activeLayerId).toBe(ids.txt);
  });
  it.each(['removed', 'locked'] as const)(
    'does not switch tools when the rendered text target is %s',
    async (change) => {
      await mount();
      const oldArea = area();
      textEdit.target.mockImplementation((layer: unknown) => ({
        layerId: (layer as Layer).id,
        args: { toolName: 'text' },
      }));
      textEdit.goToTool.mockClear();
      act(() => {
        if (change === 'removed') live().layers.removeLayer(ids.txt);
        else live().layers.updateLayer(ids.txt, { locked: true }, LOCK_LAYER_ACTION);
        const current = live().store.getCurrentState();
        if (change === 'removed') expect(current.layers[ids.txt]).toBeUndefined();
        else expect(current.layers[ids.txt]?.locked).toBe(true);
        expect(oldArea.isConnected).toBe(true);
        fireEvent.doubleClick(oldArea, { clientX: 33.5 * ZOOM, clientY: 23.5 * ZOOM });
        expect(textEdit.goToTool).not.toHaveBeenCalled();
      });
    }
  );
  it('does not switch tools when another document reuses the same layer id', async () => {
    await mount();
    const oldArea = area();
    textEdit.target.mockImplementation((layer: unknown) => ({
      layerId: (layer as Layer).id,
      args: { toolName: 'text' },
    }));
    textEdit.goToTool.mockClear();
    act(() => {
      const current = live().store.getCurrentState();
      const frame = current.documentFrame ?? { x: 0, y: 0, ...current.totalSize };
      live().dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'replacement-move-target',
          history: [
            {
              id: 'replacement-open',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: ids.txt,
              documentSource: { layers: current.layers, size: current.totalSize, frame },
            },
          ],
          historyIndex: 0,
          updates: {
            layers: current.layers,
            activeLayerId: current.activeLayerId,
            hasImage: true,
            totalSize: current.totalSize,
            documentFrame: frame,
          },
        },
      });
      expect(live().store.getCurrentState().documentId).toBe('replacement-move-target');
      expect(live().store.getCurrentState().layers[ids.txt]).toBeDefined();
      expect(oldArea.isConnected).toBe(true);
      fireEvent.doubleClick(oldArea, { clientX: 33.5 * ZOOM, clientY: 23.5 * ZOOM });
      expect(textEdit.goToTool).not.toHaveBeenCalled();
    });
  });
});
