/**
 * The reference point through the real provider: the preview, both commit routes, the history entry and
 * undo/redo must hold the same matrix, including on a layer that already carries a retained transform.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getLayerPresentationCorners } from '../affine-transform.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { TransformToolArgs } from '../../tools/transform.ts';

const POS = { x: 30, y: 50, width: 80, height: 40 };

const transformArgs = (overrides: Partial<TransformToolArgs>): TransformToolArgs => ({
  toolName: 'transform',
  rotate: 0,
  mirrorH: false,
  mirrorV: false,
  skewX: 0,
  skewY: 0,
  trapezoid: 0,
  resizeX: 100,
  resizeY: 100,
  ...overrides,
});

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

async function open() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  const data = new Uint8ClampedArray(POS.width * POS.height * 4).fill(255);
  const bitmap = bitmapFrom({
    data,
    width: POS.width,
    height: POS.height,
    colorSpace: 'srgb',
  } as unknown as ImageData);
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap, name: 'photo', pos: POS, isBedrock: false }, true);
  });
  return { result, id: result.current.store.activeLayerId! };
}

type Harness = Awaited<ReturnType<typeof open>>;

const matrices = ({ result, id }: Harness) =>
  result.current.store.layers[id]!.operations.map((operation) =>
    operation.kind === 'affine-transform' ? operation.transform : null
  );

/** Previews, then commits the way `route` does, and returns the matrix the preview showed. */
async function edit({ result, id }: Harness, args: TransformToolArgs, route: 'options bar' | 'direct') {
  const toolArgs = args as ToolArgs;
  let previewed: unknown;
  await act(async () => {
    expect(result.current.layers.tempUpdateLayer({ id, toolArgs })).toBe(true);
    const preview = result.current.store.previewLayers.current[id]!.layer.operations.at(-1)!;
    previewed = preview.kind === 'affine-transform' ? preview.transform : null;
    if (route === 'options bar') result.current.layers.commitDirtyTool();
    else expect(await result.current.layers.updateLayerByTool({ id, toolArgs })).toBe(true);
  });
  return previewed;
}

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

const corners = ({ result, id }: Harness) =>
  getLayerPresentationCorners(result.current.store.layers[id]!).map(({ x, y }) => [Math.round(x), Math.round(y)]);

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(['options bar', 'direct'] as const)('a reference point committed by the %s route', (route) => {
  it('commits what it previewed as one entry, and undo and redo replay it', async () => {
    const harness = await open();
    const { result } = harness;
    const before = result.current.store.history.length;

    const rotated = await edit(harness, transformArgs({ rotate: 90 }), route);
    // A rotation about a corner moves the box, so a commit that took its pivot from the edited layer would differ.
    const turned = await edit(harness, transformArgs({ rotate: 90, referencePoint: 'top-left' }), route);

    expect(result.current.store.history).toHaveLength(before + 2);
    expect(result.current.store.history.at(-1)!.args).toStrictEqual({ toolName: 'transform', transform: turned });
    expect(matrices(harness)).toStrictEqual([rotated, turned]);
    // The on-screen top left of the rotated layer, (50,30), is still its top left.
    const committed = [
      [50, 70],
      [-30, 70],
      [-30, 30],
      [50, 30],
    ];
    expect(corners(harness)).toEqual(committed);

    await run(() => result.current.history.undo());
    expect(matrices(harness)).toStrictEqual([rotated]);
    await run(() => result.current.history.redo());
    expect(matrices(harness)).toStrictEqual([rotated, turned]);
    expect(corners(harness)).toEqual(committed);
    expect(result.current.store.durableDiagnostics).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('a reference point that is not one of the nine', () => {
  it('is refused before anything is previewed or recorded', async () => {
    const { result, id } = await open();
    const before = result.current.store.history.length;
    const toolArgs = transformArgs({ rotate: 90, referencePoint: 'middle' as never }) as ToolArgs;

    await run(async () => {
      expect(result.current.layers.tempUpdateLayer({ id, toolArgs })).toBe(false);
      expect(await result.current.layers.updateLayerByTool({ id, toolArgs })).toBe(false);
    });

    expect(result.current.store.history).toHaveLength(before);
    expect(result.current.store.layers[id]!.operations).toEqual([]);
  });
});
