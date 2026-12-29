// Added after an independent review of PEWORK-1472. A cancel releases the composite whichever layer is active, a replacement
// releases the old composite before it composes the new one (peak memory), and a same-id replacement releases too. It also
// pins the harmless half of the open residual: an unrelated cancellation of a held Sample All stroke leaves the committed
// pixels, the preview and the History as they were. Whether that cancellation should also keep the composite's identity is
// an open question on the card (it changes useLayer.ts, owned elsewhere), so it is not asserted here.
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PEWORK-1472 (added after an independent review): the lifetime of the composite a sampling stroke reads, at the points the
 * card's own files leave open. The real store, hook and clone processor run; the surface is the real composite, and
 * the size of every earlier composite is read at the moment the next one is asked for.
 */
const composed = vi.hoisted(() => ({ surfaces: [] as unknown[], liveAtCompose: [] as number[] }));
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return {
    ...actual,
    composeDocumentSample: (...input: Parameters<typeof actual.composeDocumentSample>) => {
      composed.liveAtCompose.push(
        (composed.surfaces as { width: number; height: number }[]).filter(
          ({ width, height }) => width !== 0 || height !== 0
        ).length
      );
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
import { installTrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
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
const cancel = (editor: Editor, id: string) => act(() => editor.current.layers.cancelLayerPreview(id));

const dabOf = (editor: Editor, id: string) => {
  const layer = live(editor).layers[id]!;
  const raster = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  return Array.from(raster.data.slice((2 * SIZE.width + 10) * 4, (2 * SIZE.width + 11) * 4));
};

const processor = toolProcessors['clone-stamp'].imageProcessor;
/** The composite's size at the moment each processor run was handed it. */
let handed: { width: number; height: number }[];

beforeEach(() => {
  composed.surfaces.length = 0;
  composed.liveAtCompose.length = 0;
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
const liveSizes = () =>
  (composed.surfaces as { width: number; height: number }[]).map(({ width, height }) =>
    width === 0 && height === 0 ? 'zero' : `${width}x${height}`
  );
const FULLSIZE = `${SIZE.width}x${SIZE.height}`;
const rasterOf = (editor: Editor, id: string) => {
  const layer = live(editor).layers[id]!;
  return Array.from(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data);
};
/** The live preview records. `live(editor).previewLayers` is the reducer's own empty copy, not the hook's ref. */
const previewsOf = (editor: Editor) => editor.current.store.previewLayers.current;
const heldPreviewPixels = (editor: Editor, id: string) => {
  const canvas = previewsOf(editor)[id]?.layer.tmpCanvas;
  return canvas ? Array.from(readPixelSource(canvas)!.data) : null;
};
const previewWith = (editor: Editor, id: string, sample: CloneStampSample) =>
  act(async () => {
    expect(editor.current.layers.tempUpdateLayer({ id, toolArgs: clone(sample) })).toBe(true);
  });
const commitWith = (editor: Editor, id: string, sample: CloneStampSample) =>
  act(async () => {
    expect(await editor.current.layers.updateLayerByTool({ id, toolArgs: clone(sample) })).toBe(true);
  });

/** Four ways to end something that is not the held gesture. */
type Unrelated =
  | 'another layer with a preview of its own'
  | 'another layer without one'
  | 'an id that names nothing'
  | 'no id, another layer active';
const UNRELATED: readonly Unrelated[] = [
  'another layer with a preview of its own',
  'another layer without one',
  'an id that names nothing',
  'no id, another layer active',
];
async function endSomethingElse(editor: Editor, kind: Unrelated, target: string, other: string) {
  if (kind === 'another layer with a preview of its own') {
    await act(async () => {
      expect(editor.current.layers.tempUpdateLayer({ id: other, toolArgs: clone('current-layer') })).toBe(true);
    });
  }
  if (kind === 'another layer with a preview of its own' || kind === 'another layer without one')
    await cancel(editor, other);
  else if (kind === 'an id that names nothing') await cancel(editor, 'no-such-layer');
  else {
    await act(async () => editor.current.layers.setActiveLayer(other));
    await act(async () => editor.current.layers.cancelLayerPreview());
    await act(async () => editor.current.layers.setActiveLayer(target));
  }
}

describe('useLayers: where the composite of a sampling stroke ends, beyond the cases of the card\u2019s own files', () => {
  it('a cancel that names the held stroke\u2019s layer ends it even when another layer has become the active one', async () => {
    const { editor, target, other } = await openDocument();
    const entries = live(editor).history.length;
    await preview(editor, target);
    expect(liveSizes()).toEqual([FULLSIZE]);

    // The tool area cancels with the id it captured when the stroke began, whatever is selected by then.
    await act(async () => editor.current.layers.setActiveLayer(other));
    await cancel(editor, target);

    expect(liveSizes()).toEqual(['zero']);
    expect(live(editor).history).toHaveLength(entries);
    expect(previewsOf(editor)).toEqual({});
  });

  it('gives the replaced composite back before it composes the next one, so two never stand together', async () => {
    const { editor, target } = await openDocument();
    await preview(editor, target);
    await previewWith(editor, target, 'current-and-below');

    expect(composed.surfaces).toHaveLength(2);
    // How many earlier composites were still live at the moment each composite was asked for.
    expect(composed.liveAtCompose).toEqual([0, 0]);
    expect(liveSizes()).toEqual(['zero', FULLSIZE]);
  });

  it('a replacement that keeps the document\u2019s id still ends the gesture, by its revision alone', async () => {
    const { editor, target } = await openDocument();
    await preview(editor, target);
    expect(liveSizes()).toEqual([FULLSIZE]);

    const { documentId } = live(editor);
    await act(async () => {
      editor.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: { documentId, history: [], updates: { layers: {}, totalSize: SIZE, hasImage: false } },
      } as never);
    });

    expect(live(editor).documentId).toBe(documentId);
    expect(liveSizes()).toEqual(['zero']);
  });

  describe.each(['all-layers', 'current-and-below'] as const)(
    'a held %s stroke and an unrelated cancellation',
    (sample) => {
      const expectedDab = sample === 'all-layers' ? [0, 255, 0, 255] : [255, 0, 0, 255];

      /** One stroke: two previews, the end of something else (optional), one more preview, the commit. */
      async function stroke(unrelated: Unrelated | null) {
        const { editor, target, other, unmount } = await openDocument();
        const entries = live(editor).history.length;
        await previewWith(editor, target, sample);
        await previewWith(editor, target, sample);
        const heldBefore = heldPreviewPixels(editor, target);
        if (unrelated) await endSomethingElse(editor, unrelated, target, other);
        const heldAfter = heldPreviewPixels(editor, target);
        handed.length = 0;
        await previewWith(editor, target, sample);
        const nextPreview = heldPreviewPixels(editor, target);
        const handedByPreview = [...handed];
        await commitWith(editor, target, sample);
        const result = {
          heldBefore,
          heldAfter,
          nextPreview,
          handedByPreview,
          handedAll: [...handed],
          pixels: rasterOf(editor, target),
          dab: dabOf(editor, target),
          history: live(editor).history.length - entries,
          previews: { ...previewsOf(editor) },
          sizes: liveSizes(),
        };
        unmount();
        return result;
      }

      it.each(UNRELATED)(
        '%s: the preview is kept, the committed pixels and the one History entry are the same',
        async (kind) => {
          const control = await stroke(null);
          composed.surfaces.length = 0;
          const withCancel = await stroke(kind);

          expect(control.dab).toEqual(expectedDab);
          expect(withCancel.dab).toEqual(expectedDab);
          expect(withCancel.pixels).toEqual(control.pixels);
          expect(withCancel.history).toBe(1);
          expect(control.history).toBe(1);
          // The held preview is not touched by ending something else, and the next preview is the same picture.
          expect(withCancel.heldAfter).not.toBeNull();
          expect(withCancel.heldAfter).toEqual(withCancel.heldBefore);
          expect(withCancel.nextPreview).toEqual(withCancel.heldBefore);
          // Whatever the processor was handed was a whole composite, never a released one.
          expect(withCancel.handedByPreview).toEqual([SIZE]);
          expect(
            withCancel.handedAll.every(({ width, height }) => width === SIZE.width && height === SIZE.height)
          ).toBe(true);
          // The stroke's own commit still leaves nothing live.
          expect(withCancel.sizes.every((size) => size === 'zero')).toBe(true);
          expect(withCancel.previews).toEqual({});
        }
      );

      it.each(UNRELATED)('%s: the stroke\u2019s own cancel afterwards still leaves no live composite', async (kind) => {
        const { editor, target, other } = await openDocument();
        const entries = live(editor).history.length;
        await previewWith(editor, target, sample);
        await endSomethingElse(editor, kind, target, other);
        await previewWith(editor, target, sample);
        await cancel(editor, target);

        expect(liveSizes().every((size) => size === 'zero')).toBe(true);
        expect(live(editor).history).toHaveLength(entries);
        expect(previewsOf(editor)).toEqual({});
      });
    }
  );
});
