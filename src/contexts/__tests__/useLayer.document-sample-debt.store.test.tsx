/**
 * PEWORK-1952: a sampling stroke asks for its composite of the document, and the composite is never made beside memory the page
 * owes. The refusal is the answer for that moment only: it is not kept as the gesture's composite, so once the page has settled
 * its debt the next preview composes one and paints. The real store, hook, renderer and clone processor run.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** How many composites were asked for, and whether the next one is refused for a reason that is not the page's debt. */
const asked = vi.hoisted(() => ({ count: 0, refuse: false, passive: [] as (boolean | undefined)[] }));
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return {
    ...actual,
    composeDocumentSample: (...input: Parameters<typeof actual.composeDocumentSample>) => {
      asked.count += 1;
      asked.passive.push(input[2]?.passive);
      return asked.refuse ? null : actual.composeDocumentSample(...input);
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
import type { CloneStampToolArgs } from '../../tools/cloneStamp.ts';
import { defaultSettings } from '../../tools/settings.ts';
import type { Pos } from '../general-types.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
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
  const [store] = useStore();
  return { store, layers: useLayers() };
}
type Editor = { current: ReturnType<typeof useEditor> };
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

/** Bottom to top: a white Background, a red band, and the clear layer being painted. */
async function openDocument(): Promise<{ editor: Editor; target: string }> {
  const { result } = renderHook(useEditor, { wrapper: Providers });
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
  act(() => result.current.layers.setActiveLayer(target));
  return { editor: result, target };
}

/** One hard dab at (10, 2) that reads document point (1, 2): the band. */
const clone = (): CloneStampToolArgs => ({
  ...structuredClone(defaultSettings['clone-stamp']),
  size: 3,
  source: { x: 1, y: 2 },
  samplingOffset: { x: -9, y: 0 },
  points: [{ x: 10, y: 2 }],
  sample: 'all-layers',
  layerBounds: { ...FULL },
});

/** The dab the live preview of the layer holds, or null while there is none. */
const dabOf = (editor: Editor, id: string) => {
  const canvas = editor.current.store.previewLayers.current[id]?.layer.tmpCanvas;
  const raster = canvas ? readPixelSource(canvas) : null;
  return raster ? Array.from(raster.data.slice((2 * SIZE.width + 10) * 4, (2 * SIZE.width + 11) * 4)) : null;
};
const preview = async (editor: Editor, id: string) => {
  let answer: boolean | undefined;
  await act(async () => {
    try {
      answer = editor.current.layers.tempUpdateLayer({ id, toolArgs: clone() });
    } catch {
      answer = false;
    }
  });
  return answer;
};

let ready = true;
beforeEach(() => {
  ready = true;
  asked.count = 0;
  asked.refuse = false;
  asked.passive = [];
  resetOpenPhysicalScopeForTests();
  stubPixelOffscreenCanvas();
  installTrackedCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source) ?? pixelData(() => [255, 255, 255, 255]);
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
});
afterEach(() => {
  ready = true;
  openPhysicalScope().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a sampling stroke that asks for its composite while the page owes memory', () => {
  it('control: the preview composes the document and paints the dab it reads', async () => {
    const { editor, target } = await openDocument();

    expect(await preview(editor, target)).toBe(true);

    expect(dabOf(editor, target)).toEqual([255, 0, 0, 255]);
  });

  it('is refused without painting, and the next preview composes once the debt has settled', async () => {
    const { editor, target } = await openDocument();
    ready = false;
    openPhysicalScope().retire({}, () => ready);

    expect(await preview(editor, target)).not.toBe(true);
    expect(dabOf(editor, target)).not.toEqual([255, 0, 0, 255]);
    expect(asked.count).toBe(1);
    // Asked again while the page still owes: the composite is asked for again, not served from a kept refusal, and refused.
    expect(await preview(editor, target)).not.toBe(true);
    expect(asked.count).toBe(2);

    ready = true;
    expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);

    expect(await preview(editor, target)).toBe(true);
    expect(asked.count).toBe(3);
    expect(dabOf(editor, target)).toEqual([255, 0, 0, 255]);
  });

  it('keeps a refusal the page\u2019s debt did not cause, so a pointer move does not ask for it again', async () => {
    const { editor, target } = await openDocument();
    asked.refuse = true;

    expect(await preview(editor, target)).not.toBe(true);
    expect(await preview(editor, target)).not.toBe(true);

    expect(asked.count).toBe(1);
  });

  it('asks for the composite of a preview without starting a retry, and for that of a commit with one', async () => {
    const { editor, target } = await openDocument();
    ready = false;
    openPhysicalScope().retire({}, () => ready);
    const retry = vi.spyOn(openPhysicalScope(), 'retryUnsettledMemory');

    expect(await preview(editor, target)).not.toBe(true);
    expect(asked.passive).toEqual([true]);
    expect(retry).not.toHaveBeenCalled();

    await act(async () => {
      try {
        await editor.current.layers.updateLayerByTool({ id: target, toolArgs: clone() });
      } catch {
        // A commit that is refused for want of the composite may throw; what is pinned is how it asked.
      }
    });
    expect(asked.passive).toEqual([true, false]);
  });
});
