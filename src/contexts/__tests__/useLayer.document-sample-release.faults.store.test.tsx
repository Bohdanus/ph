import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PEWORK-1472: the composite a sampling stroke reads is given back through `releaseCanvas`, which tries both sides and
 * never throws. A surface whose width, height or both will not reset must not stop a commit or a cancel, must not
 * replace the commit's answer or its own error, and must be forgotten: it is released once, and never handed out again.
 * The real store, hook and clone processor run; the surface is the real composite, with its sides made to refuse.
 */
const composed = vi.hoisted(() => ({ surfaces: [] as unknown[] }));
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return {
    ...actual,
    composeDocumentSample: (...input: Parameters<typeof actual.composeDocumentSample>) => {
      const sample = actual.composeDocumentSample(...input);
      if (sample) composed.surfaces.push(sample.bitmap);
      return sample;
    },
  };
});

import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { CloneStampSample, CloneStampToolArgs } from '../../tools/cloneStamp.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors, type ProcessorToolParams } from '../../tools/toolProcessors.ts';
import type { Pos } from '../general-types.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

const SIZE = { width: 16, height: 10 };
const FULL = { x: 0, y: 0, ...SIZE } as Pos;
const CLEAR = [0, 0, 0, 0];

const pixelData = (colour: (x: number, y: number) => number[]) => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let y = 0; y < SIZE.height; y++) {
    for (let x = 0; x < SIZE.width; x++) data.set(colour(x, y), (y * SIZE.width + x) * 4);
  }
  return { data, ...SIZE, colorSpace: 'srgb' } as unknown as ImageData;
};

function useEditor() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}
type Editor = { current: ReturnType<typeof useEditor> };
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

/** Bottom to top: white Background, a red band, the clear layer being painted, a green patch above the band. */
async function openDocument(): Promise<{ editor: Editor; target: string; other: string; unmount: () => void }> {
  const { result, unmount } = renderHook(useEditor, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  const add = async (name: string, colour: (x: number, y: number) => number[]) => {
    await act(async () => {
      await result.current.layers.createLayerFromBitmap({
        bitmap: ownedBitmapFrom(pixelData(colour)),
        name,
        pos: FULL,
      });
    });
    return result.current.store.getCurrentState().activeLayerId!;
  };
  await add('band', (x) => (x < 4 ? [255, 0, 0, 255] : CLEAR));
  const target = await add('paint', () => CLEAR);
  const other = await add('above', (x, y) => (x < 4 && y < 5 ? [0, 255, 0, 255] : CLEAR));
  act(() => result.current.layers.setActiveLayer(target));
  return { editor: result, target, other, unmount };
}

/** One hard dab at (10, 2) that reads document point (1, 2): the band, or the patch above it. */
const clone = (sample: CloneStampSample): CloneStampToolArgs => ({
  ...structuredClone(defaultSettings['clone-stamp']),
  size: 3,
  source: { x: 1, y: 2 },
  samplingOffset: { x: -9, y: 0 },
  points: [{ x: 10, y: 2 }],
  sample,
  layerBounds: { ...FULL },
});

const live = (editor: Editor) => editor.current.store.getCurrentState();
const preview = (editor: Editor, id: string) =>
  act(async () => {
    expect(editor.current.layers.tempUpdateLayer({ id, toolArgs: clone('all-layers') })).toBe(true);
  });
const commit = async (editor: Editor, id: string) => {
  let answer: boolean | undefined;
  await act(async () => {
    answer = await editor.current.layers.updateLayerByTool({ id, toolArgs: clone('all-layers') });
  });
  return answer;
};
const cancel = (editor: Editor, id: string) => act(() => editor.current.layers.cancelLayerPreview(id));

const dabOf = (editor: Editor, id: string) => {
  const layer = live(editor).layers[id]!;
  const raster = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  return Array.from(raster.data.slice((2 * SIZE.width + 10) * 4, (2 * SIZE.width + 11) * 4));
};

type Side = 'width' | 'height';
const SIDE_SETS: readonly (readonly [string, readonly Side[]])[] = [
  ['width', ['width']],
  ['height', ['height']],
  ['both sides', ['width', 'height']],
];

/** Counts the attempts to set each side to 0 on a composite and makes the chosen sides throw. */
function refuseSides(surface: unknown, sides: readonly Side[]) {
  const target = surface as TrackedCanvas;
  const attempts = { width: 0, height: 0 };
  for (const side of ['width', 'height'] as const) {
    const original = Object.getOwnPropertyDescriptor(target, side)!;
    Object.defineProperty(target, side, {
      configurable: true,
      get: original.get,
      set: (value: number) => {
        if (value === 0) attempts[side] += 1;
        if (value === 0 && sides.includes(side)) throw new Error(`the ${side} cannot be reset`);
        original.set!(value);
      },
    });
  }
  return attempts;
}

const processor = toolProcessors['clone-stamp'].imageProcessor;
/** The composite's size at the moment each processor run was handed it. */
let handed: { width: number; height: number }[];

beforeEach(() => {
  composed.surfaces.length = 0;
  handed = [];
  stubPixelOffscreenCanvas();
  installTrackedCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source) ?? pixelData(() => [255, 255, 255, 255]);
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  toolProcessors['clone-stamp'].imageProcessor = (params) => {
    const { documentSample } = params as ProcessorToolParams;
    if (documentSample) {
      const { width, height } = documentSample.bitmap as OffscreenCanvas;
      handed.push({ width, height });
    }
    return processor(params);
  };
});
afterEach(() => {
  toolProcessors['clone-stamp'].imageProcessor = processor;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useLayers: a composite sample whose sides will not reset', () => {
  it('commits the same pixels whether or not the surface resets (the sample is read before it is given back)', async () => {
    const healthy = await openDocument();
    await preview(healthy.editor, healthy.target);
    expect(await commit(healthy.editor, healthy.target)).toBe(true);
    const expected = dabOf(healthy.editor, healthy.target);
    healthy.unmount();
    composed.surfaces.length = 0;

    const faulty = await openDocument();
    await preview(faulty.editor, faulty.target);
    refuseSides(composed.surfaces[0], ['width', 'height']);
    expect(await commit(faulty.editor, faulty.target)).toBe(true);

    expect(expected).toEqual([0, 255, 0, 255]);
    expect(dabOf(faulty.editor, faulty.target)).toEqual(expected);
  });

  describe.each(SIDE_SETS)('when the %s will not reset', (_label, sides) => {
    it('still commits: the answer is true, one History entry, the layer updated, the preview gone', async () => {
      const { editor, target } = await openDocument();
      const entries = live(editor).history.length;
      await preview(editor, target);
      const attempts = refuseSides(composed.surfaces[0], sides);

      expect(await commit(editor, target)).toBe(true);

      expect(attempts).toEqual({ width: 1, height: 1 });
      expect(live(editor).history).toHaveLength(entries + 1);
      expect(dabOf(editor, target)).toEqual([0, 255, 0, 255]);
      expect(editor.current.store.previewLayers.current).toEqual({});
    });

    it('still cancels: the preview is dropped, nothing is recorded, and the other side is still tried', async () => {
      const { editor, target } = await openDocument();
      const entries = live(editor).history.length;
      await preview(editor, target);
      const attempts = refuseSides(composed.surfaces[0], sides);

      await cancel(editor, target);

      expect(attempts).toEqual({ width: 1, height: 1 });
      expect(live(editor).history).toHaveLength(entries);
      expect(editor.current.store.previewLayers.current).toEqual({});
    });

    it.each(['commit', 'cancel'] as const)(
      'forgets the surface after the %s: the next gesture composes its own, and the old one is not touched again',
      async (ending) => {
        const { editor, target, unmount } = await openDocument();
        await preview(editor, target);
        const attempts = refuseSides(composed.surfaces[0], sides);
        if (ending === 'commit') await commit(editor, target);
        else await cancel(editor, target);
        handed.length = 0;

        await preview(editor, target);

        expect(composed.surfaces).toHaveLength(2);
        expect(composed.surfaces[1]).not.toBe(composed.surfaces[0]);
        expect(handed).toEqual([SIZE]);
        await cancel(editor, target);
        unmount();
        // One release per surface, however many times a gesture, a replacement or an unmount asked.
        expect(attempts).toEqual({ width: 1, height: 1 });
        expect(usesAfterRelease(composed.surfaces as TrackedCanvas[])).toEqual([]);
      }
    );

    it('keeps the commit\u2019s own error when the commit throws, and still releases the surface', async () => {
      const { editor, target } = await openDocument();
      await preview(editor, target);
      const attempts = refuseSides(composed.surfaces[0], sides);

      let failure: unknown;
      await act(async () => {
        try {
          await editor.current.layers.updateLayerByTool({ id: target, toolArgs: null as never });
        } catch (error) {
          failure = error;
        }
      });

      expect(failure).toBeInstanceOf(TypeError);
      expect(attempts).toEqual({ width: 1, height: 1 });
    });
  });

  it('releases the surface when the commit is refused, and keeps the answer false', async () => {
    const { editor, target } = await openDocument();
    await preview(editor, target);
    const attempts = refuseSides(composed.surfaces[0], ['width']);

    // The layer id names nothing, so the commit says false before it stages anything.
    let answer: boolean | undefined;
    await act(async () => {
      answer = await editor.current.layers.updateLayerByTool({ id: 'no-such-layer', toolArgs: clone('all-layers') });
    });

    expect(answer).toBe(false);
    expect(attempts).toEqual({ width: 1, height: 1 });
  });

  it('lets a commit that ends another gesture release the shared surface; the held gesture then reads a live one', async () => {
    const { editor, target, other } = await openDocument();
    await preview(editor, target);
    const attempts = refuseSides(composed.surfaces[0], ['width', 'height']);

    // A second gesture on another layer commits while the first preview is still held.
    expect(await commit(editor, other)).toBe(true);
    expect(attempts).toEqual({ width: 1, height: 1 });
    handed.length = 0;

    await preview(editor, target);

    expect(handed).toEqual([SIZE]);
    expect(composed.surfaces).toHaveLength(2);
  });

  it('composes again when the layers change during a held gesture, and gives the old surface back once', async () => {
    const { editor, target, other } = await openDocument();
    await preview(editor, target);
    const attempts = refuseSides(composed.surfaces[0], ['width']);

    await act(async () => editor.current.layers.toggleVisibility(other));
    handed.length = 0;
    await preview(editor, target);

    expect(composed.surfaces).toHaveLength(2);
    expect(composed.surfaces[1]).not.toBe(composed.surfaces[0]);
    expect(handed).toEqual([SIZE]);
    expect(attempts).toEqual({ width: 1, height: 1 });
  });
});
