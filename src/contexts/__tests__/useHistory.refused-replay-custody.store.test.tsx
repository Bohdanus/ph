/**
 * A history replay step that is refused gives back what it made for itself and nothing else, over the real hooks and
 * tracked canvases (PEWORK-1571).
 *
 * A committed Invert is undone and then redone with the processor made to refuse. For each kind of layer: the raster the
 * step staged, and the backing copy a dense layer adds, are given back once per side; the layer's own raster, which a
 * plain layer hands over unstaged, and everything the store holds are neither reset nor changed; the error that reaches
 * the log is the processor's own; the document and its history are as they were; and the next redo, with the processor
 * answering again, shows what the first commit showed.
 *
 * A processor that is not the built-in Eraser may return a canvas it keeps for later (a cache). When such a result is
 * followed by a refusal of the backing restore, that canvas is left alone. A refusal that is not an Error is handled the
 * same way.
 * Lives under src/, so no meta-test registration is needed.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installFaultCanvas, reachableCanvases } from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas, usesAfterRelease, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors, type ToolResult } from '../../tools/toolProcessors.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
const INVERT = { toolName: 'invert' } as ToolArgs;

type Config = 'plain' | 'turned' | 'dense' | 'turned-dense';

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers(), history: useHistory() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let logged: MockInstance<Console['error']>;

beforeEach(() => {
  installFaultCanvas({ cpuSelectionMask: true });
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(config: Config) {
  const { result, unmount } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const dense = config === 'dense' || config === 'turned-dense';
  const raster = dense ? { width: 24, height: 16 } : { width: LAYER.width, height: LAYER.height };
  const bitmap = new TrackedCanvas(raster.width, raster.height);
  const paint = bitmap.getContext();
  for (let y = 0; y < raster.height; y++) {
    for (let x = 0; x < raster.width; x++) {
      paint.fillStyle = `rgba(${(x * 29) % 256}, ${(y * 31) % 256}, 90, ${0.4 + ((x + y) % 4) * 0.2})`;
      paint.fillRect(x, y, 1, 1);
    }
  }
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap: bitmap as never, name: 'subject', pos: { ...LAYER } });
  });
  const id = result.current.store.activeLayerId!;
  if (config === 'turned' || config === 'turned-dense') {
    const turned = { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs;
    await act(async () => {
      await result.current.layers.updateLayerByTool({ id, toolArgs: turned });
    });
  }
  return { result, id, unmount };
}
type Handle = Awaited<ReturnType<typeof open>>;

const picture = (source: unknown) => {
  const read = source ? readPixelSource(source) : null;
  return read ? `${read.width}x${read.height}:${Array.from(read.data).join(',')}` : 'none';
};
const view = (handle: Handle) => {
  const { store } = handle.result.current;
  const layer = store.layers[handle.id]!;
  return {
    raster: picture(layer.tmpCanvas ?? layer.bitmap),
    pos: layer.pos,
    history: [store.history.length, store.historyIndex],
  };
};
const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
const undo = async (handle: Handle) => {
  await act(async () => {
    await handle.result.current.history.undo();
  });
  await settle();
};
const redo = async (handle: Handle) => {
  await act(async () => {
    await handle.result.current.history.redo();
  });
  await settle();
};
const commit = async (handle: Handle) => {
  await act(async () => {
    expect(await handle.result.current.layers.updateLayerByTool({ id: handle.id, toolArgs: INVERT })).toBe(true);
  });
  await settle();
};

const logText = () =>
  logged.mock.calls.map((call) => call.map((part) => (part instanceof Error ? part.message : String(part))).join(' '));

/** Invert, made to answer as asked: through, or refusing after it did its work (so the staged raster has been drawn on). */
function drive(refusal: () => unknown) {
  const real = toolProcessors.invert.imageProcessor;
  const handedOver: { bitmap: TrackedCanvas; backing?: TrackedCanvas; at: string; size: number[] }[] = [];
  let refusing = false;
  vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation((params) => {
    const run = real(params);
    return (args) => {
      if (refusing) {
        const given = params as unknown as { bitmap: TrackedCanvas; backing?: TrackedCanvas };
        handedOver.push({
          bitmap: given.bitmap,
          backing: given.backing,
          at: picture(given.bitmap),
          size: [given.bitmap.width, given.bitmap.height],
        });
        run(args);
        throw refusal();
      }
      return run(args);
    };
  });
  return {
    handedOver,
    refuse: (on: boolean) => {
      refusing = on;
    },
  };
}

describe('a refused history replay step', () => {
  it.each([
    ['plain', false, false],
    ['turned', true, false],
    ['dense', true, true],
    ['turned-dense', true, true],
  ] as const)(
    'on a %s layer gives back what it staged, keeps what is held, and leaves the redo after it intact',
    async (config, staged, backed) => {
      const handle = await open(config);
      const flow = drive(() => new Error('replay step refused'));
      await commit(handle);
      const committed = view(handle);
      await undo(handle);
      const undone = view(handle);
      const heldBefore = [...reachableCanvases(handle.result.current.store)];
      const picturesBefore = heldBefore.map((canvas) => picture(canvas));
      const errors = logged.mock.calls.length;

      flow.refuse(true);
      await redo(handle);
      flow.refuse(false);

      expect(flow.handedOver).toHaveLength(1);
      const [seen] = flow.handedOver;
      expect(logText().slice(errors).join('\n')).toContain('replay step refused');
      expect(view(handle)).toEqual(undone);

      if (staged) {
        expect(zeroings(seen!.bitmap)).toBe('1w/1h');
      } else {
        // A plain layer hands over its own raster: it is borrowed for the step, and is neither resized nor redrawn.
        expect([seen!.bitmap.width, seen!.bitmap.height]).toEqual(seen!.size);
        expect(picture(seen!.bitmap)).toBe(seen!.at);
      }
      if (backed) {
        expect(seen!.backing).toBeDefined();
        expect(zeroings(seen!.backing!)).toBe('1w/1h');
      } else {
        expect(seen!.backing).toBeUndefined();
      }
      // Everything the document held before is still there, unreset and unchanged.
      heldBefore.forEach((canvas, index) => {
        expect(zeroings(canvas), `held canvas #${canvas.index}`).toBe('0w/0h');
        expect(picture(canvas), `held canvas #${canvas.index}`).toBe(picturesBefore[index]);
      });
      expect(usesAfterRelease([...reachableCanvases(handle.result.current.store)])).toEqual([]);

      await redo(handle);
      expect(view(handle)).toEqual(committed);
      handle.unmount();
    }
  );

  it('gives back what it staged when the refusal is not an Error', async () => {
    const handle = await open('turned-dense');
    const flow = drive(() => 'refused as text');
    await commit(handle);
    const committed = view(handle);
    await undo(handle);
    const undone = view(handle);

    flow.refuse(true);
    await redo(handle);
    flow.refuse(false);

    const [seen] = flow.handedOver;
    expect(view(handle)).toEqual(undone);
    expect(zeroings(seen!.bitmap)).toBe('1w/1h');
    expect(zeroings(seen!.backing!)).toBe('1w/1h');
    await redo(handle);
    expect(view(handle)).toEqual(committed);
    handle.unmount();
  });

  it('does not reset a canvas another processor returned for later, when the backing restore then refuses', async () => {
    const handle = await open('dense');
    const real = toolProcessors.invert.imageProcessor;
    const kept = new TrackedCanvas(LAYER.width, LAYER.height);
    const paint = kept.getContext();
    paint.fillStyle = '#336699';
    paint.fillRect(0, 0, LAYER.width, LAYER.height);
    const keptPicture = picture(kept);
    let refusing = false;
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation((params) => {
      const run = real(params);
      // A fraction of a pixel of offset is what the backing restore refuses.
      return (args) => (refusing ? ([kept, { x: LAYER.x - 0.5 }] as unknown as ToolResult) : run(args));
    });
    await commit(handle);
    const committed = view(handle);
    await undo(handle);
    const undone = view(handle);
    const errors = logged.mock.calls.length;

    refusing = true;
    await redo(handle);
    refusing = false;

    expect(logText().slice(errors).join('\n')).toContain('Invalid raster backing placement');
    expect(view(handle)).toEqual(undone);
    expect(zeroings(kept)).toBe('0w/0h');
    expect(picture(kept)).toBe(keptPicture);
    await redo(handle);
    expect(view(handle)).toEqual(committed);
    handle.unmount();
  });

  it('does not reset what an earlier replay step returned for later, when the next step is the one that refuses', async () => {
    const handle = await open('plain');
    const real = toolProcessors.invert.imageProcessor;
    const kept = new TrackedCanvas(LAYER.width, LAYER.height);
    const paint = kept.getContext();
    paint.fillStyle = '#996633';
    paint.fillRect(0, 0, LAYER.width, LAYER.height);
    const keptPicture = picture(kept);
    let replaying = false;
    let calls = 0;
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation((params) => {
      const run = real(params);
      return (args) => {
        if (!replaying) return run(args);
        calls += 1;
        if (calls === 1) return [kept] as unknown as ToolResult;
        throw new Error('second step refused');
      };
    });
    await commit(handle);
    await commit(handle);
    const committed = view(handle);
    await undo(handle);
    await undo(handle);
    await redo(handle);
    const afterFirst = view(handle);
    const errors = logged.mock.calls.length;

    replaying = true;
    await redo(handle);
    replaying = false;

    expect(calls).toBe(2);
    expect(logText().slice(errors).join('\n')).toContain('second step refused');
    expect(view(handle)).toEqual(afterFirst);
    expect(zeroings(kept)).toBe('0w/0h');
    expect(picture(kept)).toBe(keptPicture);
    await redo(handle);
    expect(view(handle)).toEqual(committed);
    handle.unmount();
  });
});
