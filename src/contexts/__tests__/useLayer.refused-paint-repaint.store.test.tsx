/**
 * PEWORK-1952: a display paint is refused while the page owes memory, and the canvas keeps the last accepted pixels. Nothing
 * else repaints it once the page has settled, so the refused paint asks the page, once, to say when it is free (the notice the
 * other presentations that were put off wait for): no timer, no polling and no retry of its own. The real store, hook and
 * renderer run, with the debt a retirement that the test settles.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const painted = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return {
    ...actual,
    drawLayersToCanvas: (...input: Parameters<typeof actual.drawLayersToCanvas>) => {
      painted.calls += 1;
      return actual.drawLayersToCanvas(...input);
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
import type { Pos } from '../general-types.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

const SIZE = { width: 16, height: 10 };
const FULL = { x: 0, y: 0, ...SIZE } as Pos;
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

const solid = (colour: number[]) => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let index = 0; index < SIZE.width * SIZE.height; index++) data.set(colour, index * 4);
  return { data, ...SIZE, colorSpace: 'srgb' } as unknown as ImageData;
};

function useEditor() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}
type Editor = { current: ReturnType<typeof useEditor> };
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

/** Bottom to top: a red layer, a blue layer. The display shows blue. */
async function openDocument() {
  const view = renderHook(useEditor, { wrapper: Providers });
  const canvas = document.createElement('canvas');
  canvas.width = SIZE.width;
  canvas.height = SIZE.height;
  act(() => {
    view.result.current.store.canvasRef.current = canvas;
    view.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    view.result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  const add = async (name: string, colour: number[]) => {
    await act(async () => {
      await view.result.current.layers.createLayerFromBitmap({
        bitmap: ownedBitmapFrom(solid(colour)),
        name,
        pos: FULL,
      });
    });
    return view.result.current.store.getCurrentState().activeLayerId!;
  };
  const red = await add('red', RED);
  const blue = await add('blue', BLUE);
  act(() => {
    expect(view.result.current.layers.drawAllLayers()).toBe('rendered');
  });
  return { ...view, canvas, red, blue };
}

const colourOf = (canvas: HTMLCanvasElement) => Array.from(readPixelSource(canvas)!.data.slice(0, 4));
const live = (editor: Editor) => editor.current.store.getCurrentState();
/** Puts `id` on top: the display then shows it. */
const bringToTop = (editor: Editor, id: string) => {
  const sorted = Object.values(live(editor).layers).sort((left, right) => left.order - right.order);
  act(() => editor.current.layers.moveLayerAfter(id, sorted[sorted.length - 1]!.id));
};

let ready = true;
/** A debt the page owes until `ready`: the retirement of a canvas that will not empty. */
const oweMemory = () => {
  ready = false;
  openPhysicalScope().retire({}, () => ready);
};
/** The page's own retry after the cause has passed: the retirement settles and the page says it is free. */
const settle = async () => {
  ready = true;
  await act(async () => {
    expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
    await Promise.resolve();
  });
};

beforeEach(() => {
  ready = true;
  painted.calls = 0;
  resetOpenPhysicalScopeForTests();
  stubPixelOffscreenCanvas();
  installTrackedCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source) ?? solid([255, 255, 255, 255]);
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

describe('a mandatory display paint that the page\u2019s debt refused', () => {
  it('control: with nothing owed the paint of the latest state is accepted, and no repaint is waiting', async () => {
    const { result, canvas, red } = await openDocument();
    expect(colourOf(canvas)).toEqual(BLUE);

    bringToTop(result, red);
    // The editor paints the latest state once React has rendered the edit, as its layout effect does.
    act(() => {
      expect(result.current.layers.drawAllLayers()).toBe('rendered');
    });
    expect(colourOf(canvas)).toEqual(RED);
    const before = painted.calls;

    await act(async () => {
      openPhysicalScope().retire({}, () => true);
      await Promise.resolve();
    });

    expect(painted.calls).toBe(before);
  });

  it('keeps the last accepted pixels while the page owes memory, and paints the latest accepted state once after it settled', async () => {
    const { result, canvas, red } = await openDocument();
    const historyBefore = live(result).history.length;
    oweMemory();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    bringToTop(result, red);

    // The edit was accepted and the paint was refused: the display still shows the last accepted pixels.
    expect(live(result).layers[red]!.order).toBeGreaterThan(0);
    expect(colourOf(canvas)).toEqual(BLUE);
    const before = painted.calls;
    const historyAfterEdit = live(result).history;
    expect(historyAfterEdit.length).toBeGreaterThanOrEqual(historyBefore);

    await settle();

    expect(colourOf(canvas)).toEqual(RED);
    expect(painted.calls - before).toBe(1);
    // The repaint is a paint and nothing else: it adds no History entry and touches no layer.
    expect(live(result).history).toBe(historyAfterEdit);
  });

  it('is not painted by a notice that finds the page still owing, and is painted once after it settled', async () => {
    const { result, canvas, red } = await openDocument();
    oweMemory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    bringToTop(result, red);
    const before = painted.calls;

    // Another producer's retry fails: the page says it is free of release work, and it still owes.
    await act(async () => {
      expect(openPhysicalScope().retryUnsettledMemory()).toBe(true);
      await Promise.resolve();
    });
    expect(painted.calls).toBe(before);
    expect(colourOf(canvas)).toEqual(BLUE);

    await settle();

    expect(painted.calls - before).toBe(1);
    expect(colourOf(canvas)).toEqual(RED);
  });

  it('paints the latest accepted state, not the one that was refused, and does so once', async () => {
    const { result, canvas, red, blue } = await openDocument();
    oweMemory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    bringToTop(result, red);
    bringToTop(result, blue);
    const before = painted.calls;

    await settle();

    expect(colourOf(canvas)).toEqual(BLUE);
    expect(painted.calls - before).toBe(1);
  });

  it('reports the refusal once for the episode', async () => {
    const { result, red, blue } = await openDocument();
    oweMemory();
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    bringToTop(result, red);
    bringToTop(result, blue);
    bringToTop(result, red);

    expect(
      report.mock.calls.filter(([message]) => message === 'Unable to publish runtime layer presentation')
    ).toHaveLength(1);
  });

  it('is ended by an unmount: the page keeps no watcher of it, and nothing is painted when the page settles', async () => {
    const { result, unmount, red } = await openDocument();
    // The watchers of the page that are registered and not yet stopped.
    const active = new Set<() => void>();
    const scope = openPhysicalScope();
    const register = scope.watchReleaseEnd.bind(scope);
    vi.spyOn(scope, 'watchReleaseEnd').mockImplementation((notify) => {
      active.add(notify);
      const stop = register(notify);
      return () => {
        active.delete(notify);
        stop();
      };
    });
    const base = active.size;
    oweMemory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    bringToTop(result, red);
    expect(active.size).toBe(base + 1);
    const before = painted.calls;

    unmount();

    expect(active.size).toBe(base);
    await settle();
    expect(painted.calls).toBe(before);
  });

  it('is ended by a newer paint that the page accepted, and the notice that follows paints nothing more', async () => {
    const { result, canvas, red } = await openDocument();
    oweMemory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    bringToTop(result, red);

    // The debt passes without a notice (nobody retried); the next ordinary draw asks the page and is accepted.
    ready = true;
    act(() => {
      expect(result.current.layers.drawAllLayers()).toBe('rendered');
    });
    expect(colourOf(canvas)).toEqual(RED);
    const before = painted.calls;

    await act(async () => {
      openPhysicalScope().retire({}, () => true);
      await Promise.resolve();
    });

    expect(painted.calls).toBe(before);
  });

  it('asks the page nothing more than it already does: no retry is started by the notice it waits for', async () => {
    const { result, red } = await openDocument();
    oweMemory();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    bringToTop(result, red);
    const retry = vi.spyOn(openPhysicalScope(), 'retryUnsettledMemory');

    // Three notices while the page still owes: none of them starts a retry.
    for (let round = 0; round < 3; round++) {
      await act(async () => {
        const end = openPhysicalScope().beginRelease();
        end();
        await Promise.resolve();
      });
    }

    expect(retry).not.toHaveBeenCalled();
  });
});

describe('a paint with a preview in it, which comes on every pointer move', () => {
  it('only looks at the page\u2019s debt: it starts no retry and arms no repaint', async () => {
    const { result, canvas, red } = await openDocument();
    oweMemory();
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const layer = live(result).layers[red]!;
    act(() => {
      result.current.store.previewLayers.current = {
        [red]: { layer: { ...layer, opacity: 0.5 }, toolArgs: undefined },
      };
    });
    const retry = vi.spyOn(openPhysicalScope(), 'retryUnsettledMemory');

    let answer = '';
    act(() => {
      answer = result.current.layers.drawAllLayers();
      result.current.layers.drawAllLayers();
    });

    expect(answer).toBe('failed');
    expect(retry).not.toHaveBeenCalled();
    expect(colourOf(canvas)).toEqual(BLUE);
    expect(report).toHaveBeenCalled();
    const before = painted.calls;

    // No repaint was armed for a preview: the notice of a settlement paints nothing by itself.
    act(() => {
      result.current.store.previewLayers.current = {};
    });
    await settle();
    expect(painted.calls).toBe(before);
  });
});
