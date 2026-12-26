/**
 * The composite a sampling stroke reads (Clone Stamp, Smudge with Sample All Layers, Paint Bucket with Sample All Layers)
 * is a document-sized surface owned by the layers hook. Here a weak reference to it and a forced collection show whether
 * anything still holds it once the gesture has ended, while the hook stays mounted. Real store, real hook, real
 * processors; only the canvas is the pixel fixture.
 *
 * Cases that end with the hook mounted: commit, cancel, cancel followed by an edit, and another photo replacing the
 * document. Unmounting the hook is the last case. A held stroke keeps its composite through a layer switch on purpose.
 * The collection needs the engine's gc, which the test turns on for itself; the fixture's own log of canvases is cleared
 * first because it would otherwise keep every canvas alive.
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import v8 from 'node:v8';
import vm from 'node:vm';

const composed = vi.hoisted(() => ({ refs: [] as WeakRef<object>[], built: 0 }));
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return {
    ...actual,
    composeDocumentSample: (...input: Parameters<typeof actual.composeDocumentSample>) => {
      const sample = actual.composeDocumentSample(...input);
      composed.built += 1;
      if (sample) composed.refs.push(new WeakRef(sample.bitmap as object));
      return sample;
    },
  };
});

import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  pixelCanvases,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import type { Pos } from '../general-types.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';

const SIZE = { width: 16, height: 10 };
const FULL = { x: 0, y: 0, ...SIZE };
const WHITE = [255, 255, 255, 255];
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const CLEAR = [0, 0, 0, 0];
type Colour = (x: number, y: number) => number[];
const pixelData = (colour: Colour) => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let y = 0; y < SIZE.height; y++)
    for (let x = 0; x < SIZE.width; x++) data.set(colour(x, y), (y * SIZE.width + x) * 4);
  return { data, ...SIZE, colorSpace: 'srgb' } as unknown as ImageData;
};

const probe = {
  current: null as unknown as {
    store: ReturnType<typeof useStore>[0];
    dispatch: ReturnType<typeof useStore>[1];
    layers: ReturnType<typeof useLayers>;
  },
};
const Probe = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, layers };
  });
  return null;
};
const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });
const live = () => probe.current.store.getCurrentState();

const addLayer = async (name: string, colour: Colour, isBedrock = false) => {
  await run(() =>
    probe.current.layers.createLayerFromBitmap(
      {
        bitmap: bitmapFrom(pixelData(colour)),
        name,
        pos: FULL as Pos,
        isBedrock,
        ...(isBedrock ? { size: SIZE } : {}),
      } as never,
      isBedrock
    )
  );
  return live().activeLayerId!;
};

async function mountDoc() {
  const view = render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  act(() => {
    live().canvasRef.current = document.createElement('canvas');
    live().toolOverlayRef.current = document.createElement('canvas');
  });
  await addLayer('Background', () => WHITE, true);
  const band = await addLayer('band', (x) => (x < 4 ? RED : CLEAR));
  const target = await addLayer('paint', () => CLEAR);
  const above = await addLayer('above', (x, y) => (x < 4 && y < 5 ? GREEN : CLEAR));
  await run(() => probe.current.layers.setActiveLayer(target));
  return { view, band, target, above };
}

type Kind = 'clone-all' | 'clone-below' | 'smudge' | 'bucket';
const argsFor = (kind: Kind, target: string) => {
  switch (kind) {
    case 'clone-all':
    case 'clone-below':
      return {
        ...structuredClone(defaultSettings['clone-stamp']),
        size: 3,
        source: { x: 1, y: 2 },
        samplingOffset: { x: -9, y: 0 },
        points: [{ x: 10, y: 2 }],
        sample: kind === 'clone-all' ? 'all-layers' : 'current-and-below',
        layerBounds: { ...FULL },
      };
    case 'smudge':
      return {
        ...structuredClone(defaultSettings.smudge),
        toolName: 'smudge',
        size: 3,
        hardness: 100,
        strength: 90,
        points: [
          { x: 2, y: 2 },
          { x: 8, y: 2 },
        ],
        algorithm: 2,
        layerBounds: { ...FULL },
        documentBounds: { ...FULL },
        sampleAllLayers: true,
      };
    case 'bucket':
      void target;
      return {
        ...structuredClone(defaultSettings['paint-bucket']),
        toolName: 'paint-bucket',
        tolerance: 0,
        contiguous: true,
        alpha: 1,
        color: '#0000ff',
        pos: { x: 10, y: 5 },
        sampleAllLayers: true,
        layerBounds: { ...FULL },
      };
  }
};

const collectGarbage = async () => {
  v8.setFlagsFromString('--expose-gc');
  const collect = vm.runInNewContext('gc') as () => void;
  for (let round = 0; round < 8; round++) {
    collect();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
};

beforeEach(() => {
  composed.refs.length = 0;
  composed.built = 0;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const read = readPixelSource(source) ?? pixelData(() => WHITE);
    const { data, width, height } = read;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const KINDS: Kind[] = ['clone-all', 'clone-below', 'smudge', 'bucket'];
const ENDINGS = ['commit', 'cancel', 'cancel then edit', 'replace document', 'unmount'] as const;
type Ending = (typeof ENDINGS)[number];
/** Each collection costs a fraction of a second, so by default every sampling tool is checked at commit and cancel, and
 * one tool at the other endings. Set `DOCUMENT_SAMPLE_COLLECTION_FULL=1` for every tool at every ending. */
const EVERY_ENDING = process.env.DOCUMENT_SAMPLE_COLLECTION_FULL === '1';
const CASES: (readonly [Kind, Ending])[] = KINDS.flatMap((kind) =>
  ENDINGS.filter((ending) => EVERY_ENDING || ending === 'commit' || ending === 'cancel' || kind === 'clone-all').map(
    (ending) => [kind, ending] as const
  )
);

const surfaceOf = () => composed.refs.at(-1)!.deref() as unknown as { width: number; height: number } | undefined;
const pixelAt = (x: number, y: number) => {
  const { data, width } = readPixelSource(composed.refs.at(-1)!.deref())!;
  return Array.from(data.slice((y * width + x) * 4, (y * width + x + 1) * 4));
};

describe('the composite of a sampling stroke after the gesture ends', () => {
  it.each(CASES)(
    '%s: nothing holds it after %s',
    async (kind, ending) => {
      const { view, target, band } = await mountDoc();
      const args = argsFor(kind, target) as never;
      await run(() => expect(probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args })).toBe(true));
      expect(composed.built).toBe(1);
      const surface = composed.refs[0]!;
      // a second preview of the same stroke reuses it
      await run(() => expect(probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args })).toBe(true));
      expect(composed.built).toBe(1);
      let mounted = true;
      if (ending === 'commit') {
        await run(async () =>
          expect(await probe.current.layers.updateLayerByTool({ id: target, toolArgs: args })).toBe(true)
        );
      } else if (ending === 'cancel' || ending === 'cancel then edit') {
        await run(() => probe.current.layers.cancelLayerPreview(target));
        if (ending === 'cancel then edit') await run(() => probe.current.layers.toggleVisibility(band));
      } else if (ending === 'replace document') {
        await run(() => {
          probe.current.dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId: 'other-doc',
              history: [],
              updates: { layers: {}, totalSize: SIZE, hasImage: false },
            },
          } as never);
        });
      } else {
        view.unmount();
        mounted = false;
      }
      // the test's own handle must not be what keeps the hook's closures alive
      probe.current = null as never;
      pixelCanvases.length = 0;
      await collectGarbage();
      expect(surface.deref(), 'the composite surface is still reachable').toBeUndefined();
      if (mounted) view.unmount();
    },
    30_000
  );

  it('keeps it through a layer switch while a stroke is held, which the held stroke commits against', async () => {
    const { view, target, band } = await mountDoc();
    const args = argsFor('clone-all', target) as never;
    await run(() => probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args }));
    const surface = composed.refs[0]!;
    await run(() => probe.current.layers.setActiveLayer(band));
    await run(() => probe.current.layers.setActiveLayer(target));
    expect(composed.built).toBe(1);
    probe.current = null as never;
    pixelCanvases.length = 0;
    await collectGarbage();
    expect(surface.deref()).toBeDefined();
    view.unmount();
  }, 30_000);
});

describe('a stroke after the composite was given up samples fresh pixels', () => {
  it.each(['clone-all', 'clone-below'] as const)(
    '%s: after a commit it composes again from the edited layers',
    async (kind) => {
      const { target, above } = await mountDoc();
      const dab = (id: string) => {
        const layer = live().layers[id]!;
        const { data, width } = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
        return Array.from(data.slice((2 * width + 10) * 4, (2 * width + 11) * 4));
      };
      const args = argsFor(kind, target) as never;
      await run(() => probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args }));
      await run(async () =>
        expect(await probe.current.layers.updateLayerByTool({ id: target, toolArgs: args })).toBe(true)
      );
      expect(composed.built).toBe(1);
      expect(dab(target)).toEqual(kind === 'clone-all' ? GREEN : RED);
      await run(() => probe.current.layers.toggleVisibility(above));
      await run(() => probe.current.layers.setActiveLayer(target));
      await run(() => probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args }));
      expect(composed.built).toBe(2);
      await run(async () =>
        expect(await probe.current.layers.updateLayerByTool({ id: target, toolArgs: args })).toBe(true)
      );
      expect(dab(target)).toEqual(RED);
    },
    30_000
  );

  it('after a cancel the next stroke composes a whole new surface instead of reusing the one that was zeroed', async () => {
    const { target } = await mountDoc();
    const args = argsFor('clone-all', target) as never;
    await run(() => probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args }));
    const first = surfaceOf()!;
    expect([first.width, first.height]).toEqual([SIZE.width, SIZE.height]);
    await run(() => probe.current.layers.cancelLayerPreview(target));
    expect([first.width, first.height]).toEqual([0, 0]);
    await run(() => probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args }));
    expect(composed.built).toBe(2);
    const second = surfaceOf()!;
    expect(second).not.toBe(first);
    expect([second.width, second.height]).toEqual([SIZE.width, SIZE.height]);
    expect(pixelAt(0, 0)).toEqual(GREEN);
  }, 30_000);

  it('a layer edit that does not end the gesture rebuilds the composite, which then shows the edit', async () => {
    const { target, above } = await mountDoc();
    const args = argsFor('clone-all', target) as never;
    await run(() => probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args }));
    expect(pixelAt(0, 0)).toEqual(GREEN);
    await run(() => probe.current.layers.toggleVisibility(above));
    await run(() => probe.current.layers.tempUpdateLayer({ id: target, toolArgs: args }));
    expect(composed.built).toBe(2);
    expect(pixelAt(0, 0)).toEqual(RED);
  }, 30_000);
});
