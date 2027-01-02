/**
 * PEWORK-2432 witness: a live preview does not look at whether its working canvases emptied.
 *
 * A raster preview over a turned, dense layer stages a copy of the layer, restores the processor's output onto the
 * raster and gives the copy and the output back with `releaseCanvas`, which swallows what the assignments throw
 * and reads nothing back. A canvas that will not empty is then held by nobody, the page is not told, and the next
 * preview allocates beside it.
 *
 * Real Store, `useLayers` and Invert processor over canvas doubles whose setters are made to fail. No browser has
 * been seen to refuse these assignments and no native step is driven. Each `it.fails` states the behaviour wanted
 * and turns into an unexpected pass once it holds.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers } from '../useLayer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
const DENSE = { width: 24, height: 16 };
const INVERT = { toolName: 'invert' } as ToolArgs;

type Side = 'width' | 'height';
type Mode = 'ignores' | 'throws on' | 'takes and then throws on';

/** Which canvas, by the number of canvases made before it, refuses to empty. */
let spoiled: { index: number; mode: Mode; sides: readonly Side[] } | null = null;
let made: readonly Surface[] = [];

class Surface extends TrackedCanvas {
  /** Lets the canvas empty again. */
  heal: () => void = () => {};

  constructor(width: number, height: number) {
    super(width, height);
    if (spoiled?.index !== this.index) return;
    const { mode, sides } = spoiled;
    const originals = sides.map((side) => [side, Object.getOwnPropertyDescriptor(this, side)!] as const);
    this.heal = () => originals.forEach(([side, own]) => Object.defineProperty(this, side, own));
    for (const [side, own] of originals) {
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (value !== 0) return own.set!.call(this, value);
          if (mode === 'takes and then throws on') own.set!.call(this, value);
          if (mode !== 'ignores') throw new Error(`the canvas refused its ${side}`);
        },
      });
    }
  }
}

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  spoiled = null;
  made = installTrackedCanvas() as readonly Surface[];
  installPixelCanvasElement();
  vi.stubGlobal('OffscreenCanvas', Surface);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
});
afterEach(() => {
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A grey layer twice as dense as its frame, turned a quarter, so a preview has to stage it. */
async function openLayer() {
  const { result } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const bitmap = new TrackedCanvas(DENSE.width, DENSE.height);
  const paint = bitmap.getContext()!;
  paint.fillStyle = '#5a5a5a';
  paint.fillRect(0, 0, DENSE.width, DENSE.height);
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap: bitmap as never, name: 'subject', pos: { ...LAYER } });
  });
  const id = result.current.store.activeLayerId!;
  await act(async () => {
    const turned = { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs;
    expect(await result.current.layers.updateLayerByTool({ id, toolArgs: turned })).toBe(true);
  });
  const preview = () => {
    let answer: boolean | undefined;
    act(() => {
      answer = result.current.layers.tempUpdateLayer({ id, toolArgs: INVERT });
    });
    return answer;
  };
  const shown = () => result.current.store.previewLayers.current[id]?.layer.tmpCanvas as unknown as Surface | undefined;
  const state = () => result.current.store.getCurrentState();
  return { preview, shown, state };
}

/** The canvases one successful preview makes, in order. */
const [STAGED, RASTER, OUTPUT] = [0, 1, 2];
const whole = (surface: Surface) => surface.width > 0 || surface.height > 0;

/** The same canvas is owed, nothing heavy or further preview is admitted beside it, and one retry empties it. */
function expectOwedUntilRetried(owed: Surface, preview: () => boolean | undefined) {
  const page = pageView();
  expect(page.retirementStarted(owed)).toBe(true);
  expect(page.holdHeavy('the next producer')).toBeNull();
  const count = made.length;
  expect(preview()).toBe(false);
  expect(made).toHaveLength(count);
  owed.heal();
  spoiled = null;
  expect(page.retryUnsettledMemory()).toBe(false);
  expect([owed.width, owed.height]).toEqual([0, 0]);
  expect(preview()).toBe(true);
}

describe('a preview whose working canvases empty', () => {
  it('control: keeps only the raster it shows, and accepts nothing into the document', async () => {
    const { preview, shown, state } = await openLayer();
    const before = state();
    const mark = made.length;

    expect(preview()).toBe(true);

    const own = made.slice(mark);
    expect(own).toHaveLength(3);
    expect(shown()).toBe(own[RASTER]);
    expect([own[STAGED]!, own[OUTPUT]!].filter(whole)).toEqual([]);
    expect(state().layers).toBe(before.layers);
    expect(state().history).toBe(before.history);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});

const MODES = ['ignores', 'throws on'] as const;
const SIDES = [
  ['width', ['width']],
  ['height', ['height']],
  ['width and height', ['width', 'height']],
] as const;

/** A preview with one of its canvases spoiled. `failed` makes the processor throw after the stage is made. */
async function previewSpoiling(canvas: number, mode: Mode, sides: readonly Side[], failed = false) {
  const photo = await openLayer();
  const failure = new Error('the processor failed');
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  if (failed) {
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementationOnce(() => () => {
      throw failure;
    });
  }
  const mark = made.length;
  spoiled = { index: mark + canvas, mode, sides };
  const answer = photo.preview();
  return { ...photo, answer, owed: made[mark + canvas]!, failure, logged };
}

describe.each(MODES)('a canvas that %s an emptying', (mode) => {
  describe.each([
    ['the staged copy', STAGED],
    ['the processor output', OUTPUT],
  ])('%s of a preview that is shown', (_, canvas) => {
    describe.each(SIDES)('of its %s', (_side, sides) => {
      it('control: stays whole while the preview is shown', async () => {
        const { answer, owed, shown } = await previewSpoiling(canvas, mode, sides);

        expect(answer).toBe(true);
        expect(whole(owed)).toBe(true);
        expect(whole(shown()!)).toBe(true);
      });

      it.fails('is owed until retried, the shown preview kept', async () => {
        const { owed, shown, preview } = await previewSpoiling(canvas, mode, sides);
        const kept = shown();

        expect(whole(kept!)).toBe(true);
        expectOwedUntilRetried(owed, preview);
      });
    });
  });

  describe.each([
    ['the staged copy', STAGED],
    ['the dense raster copy', RASTER],
  ])('%s of a preview whose processor fails', (_, canvas) => {
    describe.each(SIDES)('of its %s', (_side, sides) => {
      it('control: refuses the preview with the processor failure reported', async () => {
        const { answer, owed, shown, failure, logged } = await previewSpoiling(canvas, mode, sides, true);

        expect(answer).toBe(false);
        expect(shown()).toBeUndefined();
        expect(logged).toHaveBeenCalledWith(failure);
        expect(whole(owed)).toBe(true);
      });

      it.fails('is owed until retried', async () => {
        const { owed, preview } = await previewSpoiling(canvas, mode, sides, true);

        expectOwedUntilRetried(owed, preview);
      });
    });
  });
});

describe.each(['width', 'height'] as const)('a canvas that takes its %s and then throws', (side) => {
  it.each([STAGED, OUTPUT])('control: leaves nothing held for canvas %i of a shown preview', async (canvas) => {
    const { answer, owed } = await previewSpoiling(canvas, 'takes and then throws on', [side]);

    expect(answer).toBe(true);
    expect(owed[side]).toBe(0);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});
