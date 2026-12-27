/**
 * What a live Eraser stroke on a layer with a physical backing leaves behind, driven through the real hook, the real
 * Eraser and tracked canvases: previews, a commit, an undo and a redo.
 *
 * The books for the two scratch canvases the backing restoration makes (the opaque input and the Eraser's coverage): an
 * accepted call gives both back, each side once, and a refused call gives back every canvas it made before the Eraser's
 * own, so a pointer move leaves no scratch behind; nothing the layer or its preview holds is ever reset; and a size
 * setter that refuses changes neither the answer nor one pixel. A layer with no backing, and a tool with no coverage,
 * make no scratch at all.
 *
 * An accepted preview also gives back its staged raster and the processor output that the backing replaces
 * (PEWORK-1572). What this file does NOT claim: the same for a redo, whose replay gives back only the two scratch
 * canvases.
 * The preview count is 120 by default; set ERASER_BACKING_SWEEP_MOVES for a long run.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const MOVES = Number(process.env.ERASER_BACKING_SWEEP_MOVES ?? '120');
const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };

type Config = 'plain' | 'turned' | 'dense' | 'turned-dense';
type Refusal = 'width' | 'height' | 'both';

/** A tracked canvas that refuses on a script, by the order it was made in after `arm`. */
class ScriptedCanvas extends TrackedCanvas {
  static made = 0;
  static plan = {
    refuse: new Map<number, Refusal>(),
    refuseAll: null as Refusal | null,
    nullContext: new Set<number>(),
    contextThrows: new Set<number>(),
    readFails: new Map<number, number>(),
  };
  readonly order: number;
  reads = 0;

  constructor(width: number, height: number) {
    super(width, height);
    this.order = ScriptedCanvas.made;
    ScriptedCanvas.made += 1;
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          const refusal = ScriptedCanvas.plan.refuseAll ?? ScriptedCanvas.plan.refuse.get(this.order);
          if (refusal && (refusal === 'both' || refusal === side)) {
            this.record(`set-${side}:${value}`);
            throw new Error('The canvas cannot be resized');
          }
          own.set!(value);
        },
      });
    }
    const read = this.ctx.getImageData.bind(this.ctx);
    this.ctx.getImageData = (...args: Parameters<typeof read>) => {
      const nth = this.reads;
      this.reads += 1;
      if (ScriptedCanvas.plan.readFails.get(this.order) === nth) throw new Error('read refused');
      return read(...args);
    };
  }

  getContext() {
    if (ScriptedCanvas.plan.contextThrows.has(this.order)) throw new Error('context refused');
    if (ScriptedCanvas.plan.nullContext.has(this.order)) return null as never;
    return super.getContext();
  }
}

type Plan = Partial<typeof ScriptedCanvas.plan>;
const arm = (plan: Plan = {}) => {
  ScriptedCanvas.made = 0;
  ScriptedCanvas.plan = {
    refuse: new Map(),
    refuseAll: null,
    nullContext: new Set(),
    contextThrows: new Set(),
    readFails: new Map(),
    ...plan,
  };
};

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers(), history: useHistory() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let made: readonly TrackedCanvas[] = [];
let logged: MockInstance<Console['error']>;

beforeEach(() => {
  made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', ScriptedCanvas as unknown as typeof OffscreenCanvas);
  arm();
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

const stroke = (variant = 0, selected = false): ToolArgs =>
  ({
    toolName: 'eraser',
    mode: 'brush',
    lineWidth: 3 + (variant % 3),
    alpha: 0.5 + 0.1 * (variant % 5),
    hardness: 50,
    spacing: 25,
    ...(variant % 2 ? {} : { flow: 100 }),
    color: '#000000',
    points: [
      { x: 2 + (variant % 4), y: 2 },
      { x: 7 + (variant % 3), y: 4 + (variant % 2) },
    ],
    ...(selected
      ? {
          selection: getSelectionProcessorSnapshot(
            createCommittedRectangleSelection({
              id: 'sel-1',
              rect: { x1: 8, y1: 6, x2: 14, y2: 11 },
              imageSize: DOCUMENT,
            })!,
            { x: LAYER.x, y: LAYER.y }
          ),
        }
      : {}),
  }) as unknown as ToolArgs;

async function open(config: Config) {
  const { result, unmount } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const raster = config === 'dense' || config === 'turned-dense' ? { width: 24, height: 16 } : LAYER;
  const bitmap = new OffscreenCanvas(raster.width, raster.height) as unknown as TrackedCanvas;
  const paint = bitmap.getContext()!;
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
      expect(await result.current.layers.updateLayerByTool({ id, toolArgs: turned })).toBe(true);
    });
  }
  return { result, id, unmount };
}
type Handle = Awaited<ReturnType<typeof open>>;

/** Every canvas reachable from the store: the layers, their runtime rasters and the live previews. */
function held(root: unknown): Set<TrackedCanvas> {
  const found = new Set<TrackedCanvas>();
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== 'object' || depth > 10) return;
    if (value instanceof TrackedCanvas) {
      found.add(value);
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (typeof Node !== 'undefined' && value instanceof Node) return;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
    if (value instanceof Map || value instanceof Set) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    for (const key of Object.keys(value)) {
      try {
        visit((value as Record<string, unknown>)[key], depth + 1);
      } catch {
        // A getter that refuses is not a canvas.
      }
    }
  };
  visit(root, 0);
  return found;
}

const pixels = (source: unknown) => {
  const read = source ? readPixelSource(source) : null;
  return read ? `${read.width}x${read.height}:${Array.from(read.data).join(',')}` : 'none';
};

/** What the user would see and what the document keeps: the preview if there is one, else the committed raster. */
function shown(handle: Handle) {
  const { store } = handle.result.current;
  const live = (store.previewLayers as { current: Record<string, { layer: { tmpCanvas: unknown } }> }).current[
    handle.id
  ]?.layer.tmpCanvas;
  const layer = store.layers[handle.id]!;
  return { preview: pixels(live), committed: pixels(layer.tmpCanvas ?? layer.bitmap), history: store.history.length };
}

type Call = {
  answer: boolean;
  fresh: TrackedCanvas[];
  /** Made by the call, not held afterwards, and given back once per side. */
  given: TrackedCanvas[];
  /** Made by the call, not held, and untouched. */
  left: TrackedCanvas[];
  /** Held before or after the call and touched by a reset. */
  heldReset: TrackedCanvas[];
  errors: number;
};

function preview(handle: Handle, toolArgs: ToolArgs, plan: Plan = {}): Call {
  const before = held(handle.result.current.store);
  const mark = made.length;
  const errors = logged.mock.calls.length;
  arm(plan);
  let answer = false;
  act(() => {
    answer = handle.result.current.layers.tempUpdateLayer({ id: handle.id, toolArgs });
  });
  arm();
  return books(handle, before, mark, answer, errors);
}

function books(handle: Handle, before: Set<TrackedCanvas>, mark: number, answer: boolean, errors: number): Call {
  const after = held(handle.result.current.store);
  const fresh = made.slice(mark);
  const freshSet = new Set(fresh);
  return {
    answer,
    fresh,
    given: fresh.filter((canvas) => !after.has(canvas) && zeroings(canvas) === '1w/1h'),
    left: fresh.filter((canvas) => !after.has(canvas) && zeroings(canvas) === '0w/0h'),
    heldReset: [...new Set([...before, ...after])].filter(
      (canvas) => zeroings(canvas) !== '0w/0h' && !(freshSet.has(canvas) && !after.has(canvas))
    ),
    errors: logged.mock.calls.length - errors,
  };
}

const SCRATCH_SIZE: Record<Config, readonly [number, number]> = {
  plain: [12, 8],
  turned: [8, 12],
  dense: [12, 8],
  'turned-dense': [8, 12],
};

describe('an accepted Eraser preview', () => {
  it.each(['dense', 'turned-dense'] as const)(
    'on a %s layer gives back its scratch and working canvases and holds the preview it shows',
    async (config) => {
      const handle = await open(config);
      const call = preview(handle, stroke(0));

      expect(call.answer).toBe(true);
      // The staged raster, the Eraser's output, the opaque input and the coverage.
      expect(call.given).toHaveLength(4);
      expect(call.given.map((canvas) => canvas.constructedAs)).toEqual(Array(4).fill(SCRATCH_SIZE[config]));
      expect(call.left).toEqual([]);
      expect(call.heldReset).toEqual([]);
      const state = shown(handle);
      expect(state.preview).not.toBe('none');
      expect(state.preview).not.toBe(state.committed);
      handle.unmount();
    }
  );

  it.each([
    ['plain', 0],
    ['turned', 1],
  ] as const)('on a %s layer, which has no backing, gives back only what it staged', async (config, staged) => {
    const handle = await open(config);
    const call = preview(handle, stroke(0));

    expect(call.answer).toBe(true);
    expect(call.given).toHaveLength(staged);
    expect(call.left).toEqual([]);
    expect(call.heldReset).toEqual([]);
    handle.unmount();
  });

  it('is the same picture whether or not the scratch canvases agree to be reset', async () => {
    for (const config of ['dense', 'turned-dense'] as const) {
      for (const selected of [false, true]) {
        for (const variant of [0, 1, 2]) {
          const reference = await open(config);
          preview(reference, stroke(variant, selected));
          const expected = shown(reference);
          reference.unmount();
          for (const plan of [
            { refuseAll: 'both' },
            { refuseAll: 'width' },
            { refuseAll: 'height' },
          ] as const satisfies readonly Plan[]) {
            const handle = await open(config);
            const call = preview(handle, stroke(variant, selected), plan);
            expect(call.answer).toBe(true);
            expect(call.errors).toBe(0);
            expect(shown(handle)).toEqual(expected);
            expect(call.heldReset).toEqual([]);
            handle.unmount();
          }
        }
      }
    }
  });

  it(`leaves no scratch behind over ${MOVES} pointer moves, and never resets the held preview`, async () => {
    const handle = await open('dense');
    const mark = made.length;
    arm();
    let given = 0;
    for (let move = 0; move < MOVES; move++) {
      const call = preview(handle, stroke(move));
      expect(call.answer).toBe(true);
      given += call.given.length;
      expect(call.heldReset).toEqual([]);
    }
    const fresh = made.slice(mark);
    const after = held(handle.result.current.store);

    expect(given).toBe(4 * MOVES);
    expect(fresh.filter((canvas) => zeroings(canvas) === '1w/1h')).toHaveLength(4 * MOVES);
    expect(fresh.filter((canvas) => zeroings(canvas) !== '0w/0h' && zeroings(canvas) !== '1w/1h')).toEqual([]);
    expect([...after].filter((canvas) => zeroings(canvas) !== '0w/0h')).toEqual([]);
    handle.unmount();
  });

  it('gives back the staged raster and output of a tool with no coverage: Invert on a dense layer', async () => {
    const handle = await open('dense');
    const withEraser = preview(handle, stroke(0));
    const invert = preview(handle, { toolName: 'invert' } as ToolArgs);

    expect(withEraser.given).toHaveLength(4);
    expect(invert.answer).toBe(true);
    expect(invert.given).toHaveLength(2);
    expect(invert.left).toEqual([]);
    handle.unmount();
  });
});

describe('a refused Eraser preview on a dense layer', () => {
  /** A clean call first, to learn how many canvases a preview makes: the last two are the opaque input and the coverage. */
  async function cleanCount(config: Config) {
    const handle = await open(config);
    const call = preview(handle, stroke(0));
    handle.unmount();
    return call.fresh.length;
  }

  it('gives back the opaque input and every staged surface when the 2d context of the opaque input is missing', async () => {
    const total = await cleanCount('dense');
    const handle = await open('dense');
    const before = shown(handle);
    const call = preview(handle, stroke(0), { nullContext: new Set([total - 2]) });

    expect(call.answer).toBe(false);
    expect(call.errors).toBe(1);
    expect(logged.mock.calls.at(-1)![0]).toEqual(new Error('An eraser coverage context is required'));
    expect(call.left).toEqual([]);
    expect(call.given).toHaveLength(call.fresh.length);
    expect(call.heldReset).toEqual([]);
    expect(shown(handle)).toEqual(before);
    handle.unmount();
  });

  it('gives back the opaque input and the staged surfaces when the restoration cannot read the coverage', async () => {
    const total = await cleanCount('dense');
    const handle = await open('dense');
    const before = shown(handle);
    // The coverage is the last canvas made; its first read is the Eraser's own, its second the restoration's.
    const call = preview(handle, stroke(0), { readFails: new Map([[total - 1, 1]]) });

    expect(call.answer).toBe(false);
    expect(call.errors).toBe(1);
    expect(call.left).toEqual([]);
    expect(call.given).toHaveLength(call.fresh.length);
    expect(call.heldReset).toEqual([]);
    expect(shown(handle)).toEqual(before);
    handle.unmount();
  });

  it('answers the same, and reports one error, whether or not the scratch canvases agree to be reset', async () => {
    const total = await cleanCount('dense');
    for (const refusal of [undefined, 'both'] as const) {
      const handle = await open('dense');
      const call = preview(handle, stroke(0), {
        readFails: new Map([[total - 1, 1]]),
        ...(refusal ? { refuseAll: refusal } : {}),
      });

      expect(call.answer).toBe(false);
      expect(call.errors).toBe(1);
      expect(call.heldReset).toEqual([]);
      handle.unmount();
    }
  });
});

describe('a committed Eraser stroke and its replay on a dense layer', () => {
  it('gives back staging, output and coverage scratch while replaying the same picture', async () => {
    const handle = await open('dense');
    const base = shown(handle);

    const mark = made.length;
    arm();
    let committed = false;
    await act(async () => {
      committed = await handle.result.current.layers.updateLayerByTool({ id: handle.id, toolArgs: stroke(0) });
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(committed).toBe(true);
    const live = shown(handle).committed;
    expect(live).not.toBe(base.committed);

    await act(async () => {
      await handle.result.current.history.undo();
    });
    expect(shown(handle).committed).toBe(base.committed);
    const redoMark = made.length;
    await act(async () => {
      await handle.result.current.history.redo();
    });
    expect(shown(handle).committed).toBe(live);

    const after = held(handle.result.current.store);
    const releasedScratch = (from: number, to?: number) =>
      made.slice(from, to).filter((canvas) => !after.has(canvas) && zeroings(canvas) === '1w/1h');
    // Both paths retire the staged raster, the logical output, the opaque input and the coverage output.
    expect(releasedScratch(mark, redoMark)).toHaveLength(4);
    expect(releasedScratch(redoMark)).toHaveLength(4);
    expect([...after].filter((canvas) => zeroings(canvas) !== '0w/0h')).toEqual([]);
    handle.unmount();
  });
});
