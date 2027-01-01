import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PEWORK-2276: the composite a sampling stroke reads is cached, and dropping it from the cache gives its canvas back
 * best effort. When a side will not reset, the pixels stay allocated, nothing remembers them, and the next stroke
 * composes a second document-sized surface on top.
 *
 * `it.fails` marks what the runtime does not do yet: it passes while the defect is there and fails once it is fixed,
 * when it becomes an ordinary test. The remaining tests are controls that must hold before and after the fix.
 * The witnesses read the page's public state only, so the fix may keep the debt however it likes.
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
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { CloneStampSample, CloneStampToolArgs } from '../../tools/cloneStamp.ts';
import { defaultSettings } from '../../tools/settings.ts';
import type { Pos } from '../general-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

const SIZE = { width: 16, height: 10 };
const FULL = { x: 0, y: 0, ...SIZE } as Pos;
const CLEAR = [0, 0, 0, 0];
const GREEN = [0, 255, 0, 255];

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
async function openDocument() {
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
  const other = await add('above', (x, y) => (x < 4 && y < 5 ? GREEN : CLEAR));
  act(() => result.current.layers.setActiveLayer(target));
  return { editor: result as Editor, target, other, unmount };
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
    editor.current.layers.tempUpdateLayer({ id, toolArgs: clone('all-layers') });
  });
const end = async (editor: Editor, id: string, ending: 'commit' | 'cancel') => {
  let answer: boolean | undefined;
  await act(async () => {
    if (ending === 'cancel') editor.current.layers.cancelLayerPreview(id);
    else answer = await editor.current.layers.updateLayerByTool({ id, toolArgs: clone('all-layers') });
  });
  return answer;
};
/** A committed change to a sampled layer: the cached composite is stale and is dropped. */
const changeSource = (editor: Editor, other: string) => act(async () => editor.current.layers.toggleVisibility(other));

const dabOf = (editor: Editor, id: string) => {
  const layer = live(editor).layers[id]!;
  const raster = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  return Array.from(raster.data.slice((2 * SIZE.width + 10) * 4, (2 * SIZE.width + 11) * 4));
};

type Side = 'width' | 'height';
type Fault = 'ignored' | 'thrown' | 'effective then thrown';
const SIDE_SETS: readonly (readonly [string, readonly Side[]])[] = [
  ['width', ['width']],
  ['height', ['height']],
  ['both sides', ['width', 'height']],
];
const UNSETTLED = (['ignored', 'thrown'] as const).flatMap((fault) =>
  SIDE_SETS.map(([label, sides]) => [fault, label, sides] as const)
);

const faults: { healed: boolean }[] = [];

/** Makes a reset to 0 of the chosen sides fail until healed, and counts the attempts. */
function faultReset(surface: unknown, fault: Fault, sides: readonly Side[]) {
  const target = surface as TrackedCanvas;
  const state = { healed: false, attempts: { width: 0, height: 0 } };
  faults.push(state);
  for (const side of ['width', 'height'] as const) {
    const original = Object.getOwnPropertyDescriptor(target, side)!;
    Object.defineProperty(target, side, {
      configurable: true,
      get: original.get,
      set: (value: number) => {
        if (value === 0) state.attempts[side] += 1;
        if (value !== 0 || state.healed || !sides.includes(side)) {
          original.set!(value);
          return;
        }
        if (fault === 'ignored') return;
        if (fault === 'effective then thrown') original.set!(value);
        throw new Error(`the ${side} cannot be reset`);
      },
    });
  }
  return state;
}

const dimensions = (surface: unknown) => {
  const { width, height } = surface as TrackedCanvas;
  return [width, height];
};

beforeEach(() => {
  composed.surfaces.length = 0;
  stubPixelOffscreenCanvas();
  installTrackedCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source) ?? pixelData(() => [255, 255, 255, 255]);
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
});
afterEach(() => {
  // The scope reset keeps memory debts, as the page would. Each test pays its own, or the next one starts refused.
  for (const fault of faults.splice(0)) fault.healed = true;
  cleanup();
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A stroke preview, its composite's reset set to fail, the source changed under it, and the stroke's next move. */
async function replacedWithFault(fault: Fault, sides: readonly Side[]) {
  const document = await openDocument();
  await preview(document.editor, document.target);
  expect(composed.surfaces).toHaveLength(1);
  const faulted = faultReset(composed.surfaces[0], fault, sides);
  await changeSource(document.editor, document.other);
  // The next move misses the cache: that is when the old composite is given back and a new one is asked for.
  await preview(document.editor, document.target);
  return { ...document, faulted };
}

describe('useLayers sample cache: controls', () => {
  it('a hit neither resets the composite nor composes again', async () => {
    const { editor, target } = await openDocument();
    await preview(editor, target);
    const spy = faultReset(composed.surfaces[0], 'ignored', []);

    await preview(editor, target);

    expect(composed.surfaces).toHaveLength(1);
    expect(spy.attempts).toEqual({ width: 0, height: 0 });
  });

  it('a changed source gives the old composite back once, then composes once', async () => {
    const { faulted } = await replacedWithFault('ignored', []);

    expect(composed.surfaces).toHaveLength(2);
    expect(faulted.attempts).toEqual({ width: 1, height: 1 });
    expect(dimensions(composed.surfaces[0])).toEqual([0, 0]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.each(SIDE_SETS)('a reset of %s that works and then throws owes nothing', async (_label, sides) => {
    await replacedWithFault('effective then thrown', sides);

    expect(dimensions(composed.surfaces[0])).toEqual([0, 0]);
    expect(composed.surfaces).toHaveLength(2);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    const release = pageView().holdHeavy('independent work');
    expect(release).not.toBeNull();
    release?.();
  });

  it('a commit stays accepted when the composite it read cannot be reset', async () => {
    const { editor, target } = await openDocument();
    const entries = live(editor).history.length;
    await preview(editor, target);
    faultReset(composed.surfaces[0], 'ignored', ['width', 'height']);

    expect(await end(editor, target, 'commit')).toBe(true);

    expect(live(editor).history).toHaveLength(entries + 1);
    expect(dabOf(editor, target)).toEqual(GREEN);
    expect(editor.current.store.previewLayers.current).toEqual({});
  });
});

describe('useLayers sample cache: a composite that will not reset', () => {
  it.fails.each(UNSETTLED)('(open defect) %s reset of %s: no second composite is started', async (fault, _l, sides) => {
    await replacedWithFault(fault, sides);

    expect(composed.surfaces).toHaveLength(1);
  });

  it.fails.each(['commit', 'cancel'] as const)(
    '(open defect) owed after a %s: the next stroke composes nothing until it is settled',
    async (ending) => {
      const { editor, target } = await openDocument();
      await preview(editor, target);
      faultReset(composed.surfaces[0], 'ignored', ['width', 'height']);
      await end(editor, target, ending);

      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().holdHeavy('independent work')).toBeNull();

      await preview(editor, target);

      expect(composed.surfaces).toHaveLength(1);
    }
  );

  it.fails.each(UNSETTLED)(
    '(open defect) %s reset of %s: the page knows it owes the pixels and refuses other heavy work',
    async (fault, _label, sides) => {
      await replacedWithFault(fault, sides);

      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().holdHeavy('independent work')).toBeNull();
    }
  );

  it.fails.each(UNSETTLED)(
    '(open defect) %s reset of %s: once it can, a retry zeroes that composite and the next stroke composes once',
    async (fault, _label, sides) => {
      const { editor, target, faulted } = await replacedWithFault(fault, sides);

      faulted.healed = true;
      pageView().retryUnsettledMemory();
      await preview(editor, target);

      expect(dimensions(composed.surfaces[0])).toEqual([0, 0]);
      expect(composed.surfaces).toHaveLength(2);
    }
  );

  it.fails('(open defect) an unmount keeps the owed composite reachable for a retry', async () => {
    const { faulted, unmount } = await replacedWithFault('ignored', ['width', 'height']);
    unmount();

    faulted.healed = true;
    pageView().retryUnsettledMemory();

    expect(dimensions(composed.surfaces[0])).toEqual([0, 0]);
  });
});
