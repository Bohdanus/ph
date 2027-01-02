/**
 * PEWORK-2424 witness: the cut a live Move keeps is dropped whether or not it emptied.
 *
 * A Move of selected pixels holds one cut canvas between previews. It is given back by `releaseCanvas`, which
 * swallows what the assignments throw and reads nothing back, and the reference is cleared at once. A cut that
 * will not empty is then held by nobody, the page is not told, and a replacement cut is made beside it.
 *
 * Real Store, `useLayers` and Move processor; the canvases are test doubles whose setters are made to fail. No
 * browser has been seen to refuse these assignments. Each `it.fails` states the behaviour wanted and turns into
 * an unexpected pass once the cut is retired with a checked receipt.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers } from '../useLayer.ts';

// The mask is drawn with a path, which the test canvases do not rasterize: the whole selection is covered here.
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  createSelectionRegionMask: () => ({
    bounds: { x: 2, y: 2, width: 4, height: 3 },
    alpha: new Uint8Array(12).fill(255),
  }),
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
/** A Move of a 4x3 selection, by `x` pixels, cut from the selection snapshot given. */
const move = (selection: object, x: number) =>
  ({
    toolName: 'reposition',
    selectionMove: {
      selectionId: 'selection',
      selection,
      layerBounds: { ...LAYER },
      delta: { x, y: 0 },
      outlineOrigin: { x: 8 + x, y: 7 },
    },
  }) as unknown as ToolArgs;
const snapshot = () => ({ points: [], featherRadius: 0, antiAlias: false });

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  made = installTrackedCanvas();
  installPixelCanvasElement();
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

/** A document with one grey layer on top, its raster `raster` pixels shown at the size of `LAYER`. */
async function openLayer() {
  const raster = LAYER;
  const { result } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const bitmap = new TrackedCanvas(raster.width, raster.height);
  const paint = bitmap.getContext()!;
  paint.fillStyle = '#5a5a5a';
  paint.fillRect(0, 0, raster.width, raster.height);
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap: bitmap as never, name: 'subject', pos: { ...LAYER } });
  });
  const id = result.current.store.activeLayerId!;
  const preview = (toolArgs: ToolArgs) => {
    let answer: boolean | undefined;
    act(() => {
      answer = result.current.layers.tempUpdateLayer({ id, toolArgs });
    });
    return answer;
  };
  return { result, preview };
}

/** The canvases of the selection's size that are still whole: the read-back surface and the cut both have it. */
const cuts = () => made.filter((surface) => surface.constructedAs.join('x') === '4x3' && !surface.released);

type Side = 'width' | 'height';
type Mode = 'ignores' | 'throws on' | 'takes and then throws on';

/** Makes the emptying of `sides` of this one canvas fail, and says which of them were asked for. */
function spoil(canvas: TrackedCanvas, mode: Mode, sides: readonly Side[]) {
  const reached = new Set<Side>();
  const originals = sides.map((side) => [side, Object.getOwnPropertyDescriptor(canvas, side)!] as const);
  for (const [side, own] of originals) {
    Object.defineProperty(canvas, side, {
      configurable: true,
      get: own.get,
      set: (value: number) => {
        if (value !== 0) return own.set!.call(canvas, value);
        reached.add(side);
        if (mode === 'takes and then throws on') own.set!.call(canvas, value);
        if (mode !== 'ignores') throw new Error(`the canvas refused its ${side}`);
      },
    });
  }
  const heal = () => originals.forEach(([side, own]) => Object.defineProperty(canvas, side, own));
  return { reached, heal };
}

/** The same cut is owed, nothing heavy is admitted beside it, and once it behaves one retry empties it. */
function expectOwedUntilRetried(held: TrackedCanvas, heal: () => void) {
  const page = pageView();
  expect(page.retirementStarted(held)).toBe(true);
  expect(page.holdHeavy('the next producer')).toBeNull();
  heal();
  expect(page.retryUnsettledMemory()).toBe(false);
  expect([held.width, held.height]).toEqual([0, 0]);
}

/** One preview made, so one cut is held. */
async function holdingACut() {
  const photo = await openLayer();
  expect(photo.preview(move(snapshot(), 1))).toBe(true);
  expect(cuts()).toHaveLength(1);
  return { ...photo, held: cuts()[0]! };
}

const BOTH: readonly Side[] = ['width', 'height'];
const SIDES = [
  ['width', ['width']],
  ['height', ['height']],
  ['width and height', BOTH],
] as const;

describe('a held cut that empties', () => {
  it('control: is emptied before one replacement is made, and the page owes nothing', async () => {
    const { preview, held } = await holdingACut();

    expect(preview(move(snapshot(), 2))).toBe(true);

    expect([held.width, held.height]).toEqual([0, 0]);
    expect(cuts()).toHaveLength(1);
    expect(cuts()[0]).not.toBe(held);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.each(SIDES)('control: one that takes its %s and then throws leaves nothing held', async (_, sides) => {
    const { preview, held } = await holdingACut();
    const { reached } = spoil(held, 'takes and then throws on', sides);

    expect(preview(move(snapshot(), 2))).toBe(true);

    expect([...reached]).toEqual(sides);
    for (const side of sides) expect(held[side]).toBe(0);
    expect(cuts()).toHaveLength(1);
  });
});

describe.each(['ignores', 'throws on'] as const)('a held cut that %s an emptying', (mode) => {
  describe.each(SIDES)('of its %s', (_, sides) => {
    it('control: keeps that side, and the document is untouched', async () => {
      const { preview, held, result } = await holdingACut();
      const before = result.current.store.getCurrentState();
      const { reached } = spoil(held, mode, sides);

      expect(preview(move(snapshot(), 2))).toBe(true);

      expect([...reached]).toEqual(sides);
      for (const side of sides) expect(held[side]).toBeGreaterThan(0);
      expect(result.current.store.getCurrentState().layers).toBe(before.layers);
      expect(result.current.store.getCurrentState().history).toBe(before.history);
    });

    it.fails('is owed until retried when the selection is cut again, and Move then works', async () => {
      const { preview, held } = await holdingACut();
      const { heal } = spoil(held, mode, sides);

      preview(move(snapshot(), 2));

      expectOwedUntilRetried(held, heal);
      expect(preview(move(snapshot(), 3))).toBe(true);
      expect(cuts()).toHaveLength(1);
    });

    it.fails('is owed until retried when the preview is cancelled', async () => {
      const { result, held } = await holdingACut();
      const { heal } = spoil(held, mode, sides);

      act(() => result.current.layers.cancelLayerPreview());

      expectOwedUntilRetried(held, heal);
    });
  });

  it.fails('gets no replacement cut while it is still held', async () => {
    const { preview, held } = await holdingACut();
    spoil(held, mode, BOTH);

    preview(move(snapshot(), 2));

    expect(cuts()).toEqual([held]);
  });
});
