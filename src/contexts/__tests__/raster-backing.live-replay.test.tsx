// Drives the REAL store: a tool edit on a 2x-oversampled raster layer is committed live (updateLayerByTool ->
// tempUpdateLayer) and then replayed through undo/redo (useHistory.applyRasterTool). Both paths must publish
// the same backing bytes at the same position, honour a processor patch, size the eraser coverage surface by the
// staged raster, and leave a trapezoid Transform at logical resolution.
// Kills mutants: G1-47 (live patch dropped),
// G1-48 (live coverage size), G1-49 (replay: transform preserved), G1-50 (replay patch dropped), G1-51 (replay coverage
// size), G1-52 (replay restoration skipped), and also G1-13, G1-35, G1-37, G1-44. The live trapezoid case cannot kill
// G1-46: `commit === 'raster' && !isTransformArgs(...)` is redundant because Transform's commit kind is 'affine-operation'.
// Limits: the SoftCanvas used here keeps its pixels across a resize, so it cannot detect a use after release, and
// the refused-replay cases use only dense layers and a mocked Eraser.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { BitmapSource } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

// Stands in for the built-in Eraser, whose identity the replay checks. The tests above spy over it.
const softEraser = vi.hoisted(() => ({
  refuseCoverage: false,
  outputs: [] as Array<{ width: number; height: number }>,
}));
vi.mock('../../tools/eraser.ts', async (importOriginal) => {
  type Size = { width: number; height: number };
  // One logical cell is erased: in the pixels, and in the coverage the backing restore reads.
  const erased = (size: Size, source: Uint8ClampedArray | null, wrong = false) => {
    const out = new OffscreenCanvas(wrong ? 1 : size.width, wrong ? 1 : size.height) as OffscreenCanvas & {
      data: Uint8ClampedArray;
    };
    softEraser.outputs.push(out);
    if (!wrong) {
      if (source) out.data.set(source);
      else out.data.fill(255);
      out.data.set([200, 1, 2, 0], 4);
    }
    return out;
  };
  return {
    ...(await importOriginal<typeof import('../../tools/eraser.ts')>()),
    eraser:
      ({ bitmap, size }: { bitmap: { data: Uint8ClampedArray }; size: Size }) =>
      () => [erased(size, bitmap.data)],
    produceBuiltinEraserCoverage: (size: Size) => erased(size, null, softEraser.refuseCoverage),
  };
});

class SoftCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    const canvas = this;
    return {
      save() {},
      restore() {},
      translate() {},
      transform() {},
      setTransform() {},
      fillStyle: '',
      filter: '',
      imageSmoothingEnabled: false,
      fillRect() {
        canvas.data.fill(255);
      },
      drawImage(source: SoftCanvas, x: number, y: number, width = source.width, height = source.height) {
        for (let dy = 0; dy < height; dy++)
          for (let dx = 0; dx < width; dx++) {
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
            const from =
              (Math.floor((dy * source.height) / height) * source.width + Math.floor((dx * source.width) / width)) * 4;
            canvas.data.set(source.data.subarray(from, from + 4), (ty * canvas.width + tx) * 4);
          }
      },
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      getImageData(x: number, y: number, width: number, height: number) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * canvas.width + x) * 4;
          data.set(canvas.data.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          canvas.data.set(image.data.subarray(start, start + image.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
    };
  }
}
const asBitmap = (canvas: SoftCanvas) => canvas as unknown as BitmapSource;
const bytesOf = (source: unknown) => {
  const carrier = source as {
    data?: Uint8ClampedArray;
    pixels?: Uint8ClampedArray;
  };
  const bytes = carrier.data ?? carrier.pixels;
  if (!bytes) throw new Error('Expected a pixel-bearing source');
  return Array.from(bytes);
};

const size = { width: 3, height: 2 };
const frame = documentFrameFromSize(size);
const bounds = { x: 10, y: 10, ...size };
// Every physical pixel is distinct. The default 6x4 source is a 2x backing for the 3x2 layer.
function rasterFixture(width = 6, height = 4) {
  const canvas = new SoftCanvas(width, height);
  for (let i = 0; i < width * height; i++) canvas.data.set([10 + i, 3, 4, 255], i * 4);
  return canvas;
}
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}
function mount(documentId: string, source = rasterFixture()) {
  const layer: Layer = {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: asBitmap(source),
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: bounds,
    presentationBounds: null,
    operations: [],
  };
  const layers = { raster: layer };
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.store.canvasRef.current = document.createElement('canvas');
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'raster',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          totalSize: size,
          documentFrame: frame,
          activeLayerId: 'raster',
          hasImage: true,
        },
      },
    });
  });
  return { ...hook, source, original: Array.from(source.data) };
}
const current = (hook: ReturnType<typeof mount>) => {
  const layer = hook.result.current.store.layers.raster!;
  return {
    layer,
    pixels: bytesOf(layer.tmpCanvas ?? layer.bitmap),
    dims: [(layer.tmpCanvas ?? layer.bitmap)!.width, (layer.tmpCanvas ?? layer.bitmap)!.height],
  };
};
const args = (value: Record<string, unknown>) => value as unknown as ToolArgs;

beforeEach(() => {
  softEraser.outputs.length = 0;
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  vi.stubGlobal('createImageBitmap', async (source: SoftCanvas) => ({
    width: source.width,
    height: source.height,
    pixels: source.data.slice(),
    close() {},
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// PEWORK-1571: a replay step that is refused gives back every surface made for it, and nothing borrowed.
describe('surfaces of a refused history replay step', () => {
  async function refusedRedo(refuse: 'processor' | 'restore' | 'eraser coverage') {
    const id = `raster-backing-replay-refused-${refuse}`;
    const made: ReleasableCanvas[] = [];
    class ReleasableCanvas extends SoftCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        Object.defineProperty(this, 'width', { value: width, writable: true });
        Object.defineProperty(this, 'height', { value: height, writable: true });
        made.push(this);
      }
    }
    vi.stubGlobal('OffscreenCanvas', ReleasableCanvas);
    const hook = mount(id);
    const toolName = refuse === 'eraser coverage' ? 'eraser' : 'brush';
    softEraser.refuseCoverage = false;
    let failing = false;
    vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((params) => () => {
      if (failing && refuse === 'processor') throw new Error('processor refused');
      const staged = (params as unknown as { bitmap: SoftCanvas }).bitmap;
      const out = new SoftCanvas(3, 2);
      out.data.set(staged.data);
      out.data.set([200, 1, 2, 255], 4);
      // A fractional offset is what the backing restore refuses.
      return failing ? [asBitmap(out), { x: bounds.x - 0.5 }] : [asBitmap(out)];
    });
    try {
      await act(async () => {
        await hook.result.current.layers.updateLayerByTool({ id: 'raster', toolArgs: args({ toolName }) });
      });
      await act(async () => {
        await hook.result.current.history.undo();
      });
      const before = current(hook).pixels;
      vi.spyOn(console, 'error').mockImplementation(() => {});
      made.length = 0;
      failing = true;
      softEraser.refuseCoverage = true;
      await act(async () => {
        await hook.result.current.history.redo();
      });
      const refused = { made: made.map((canvas) => [canvas.width, canvas.height]), before, after: current(hook) };
      const source = [hook.source.width, hook.source.height, Array.from(hook.source.data)];
      failing = false;
      softEraser.refuseCoverage = false;
      await act(async () => {
        await hook.result.current.history.redo();
      });
      return { ...refused, source, original: hook.original, redone: current(hook).pixels };
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  }

  it.each(['processor', 'restore', 'eraser coverage'] as const)(
    'releases what it made when the %s refuses',
    async (refuse) => {
      const result = await refusedRedo(refuse);
      expect(result.made.length).toBeGreaterThan(0);
      expect(result.made).toEqual(result.made.map(() => [0, 0]));
      expect(result.source).toEqual([6, 4, result.original]);
      expect(result.after.pixels).toEqual(result.before);
      expect(result.redone).not.toEqual(result.before);
    }
  );
});

describe('raster backing through the live commit and history replay', () => {
  it('publishes the same backing bytes, honouring a growth patch, live and after undo/redo', async () => {
    const id = 'raster-backing-live-replay-grow';
    const hook = mount(id);
    const processed: Array<{ bitmap: SoftCanvas; backing: SoftCanvas; output: SoftCanvas }> = [];
    try {
      vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((params) => () => {
        const input = params as unknown as { bitmap: SoftCanvas; backing: SoftCanvas };
        const staged = input.bitmap;
        const grown = new SoftCanvas(4, 3);
        processed.push({ bitmap: staged, backing: input.backing, output: grown });
        for (let y = 0; y < 2; y++) {
          grown.data.set(staged.data.subarray(y * 12, y * 12 + 12), ((y + 1) * 4 + 1) * 4);
        }
        grown.data.set([77, 0, 0, 255], 0);
        return [asBitmap(grown), { x: 9, y: 9, width: 4, height: 3 }];
      });
      let accepted = false;
      await act(async () => {
        accepted = await hook.result.current.layers.updateLayerByTool({
          id: 'raster',
          toolArgs: args({ toolName: 'brush' }),
        });
      });
      expect(accepted).toBe(true);
      // Reference: the original 6x4 backing sits at physical (2,2) of an 8x6 canvas; only the new logical cell
      // (0,0) is written, as its 2x2 physical block.
      const expected = new Uint8ClampedArray(8 * 6 * 4);
      for (let y = 0; y < 4; y++)
        for (let x = 0; x < 6; x++)
          expected.set(hook.original.slice((y * 6 + x) * 4, (y * 6 + x) * 4 + 4), ((y + 2) * 8 + x + 2) * 4);
      for (const [x, y] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ] as const)
        expected.set([77, 0, 0, 255], (y * 8 + x) * 4);
      const live = current(hook);
      expect(live.dims).toEqual([8, 6]);
      expect(live.layer.pos).toEqual({ x: 9, y: 9, width: 4, height: 3 });
      expect(live.pixels).toEqual(Array.from(expected));
      expect(Array.from(hook.source.data)).toEqual(hook.original);

      await act(async () => {
        await hook.result.current.history.undo();
      });
      expect(current(hook).dims).toEqual([6, 4]);
      processed.length = 0;
      await act(async () => {
        await hook.result.current.history.redo();
      });
      const replayed = current(hook);
      expect(replayed.dims).toEqual([8, 6]);
      expect(replayed.layer.pos).toEqual({ x: 9, y: 9, width: 4, height: 3 });
      expect(replayed.pixels).toEqual(live.pixels);
      expect(processed).toHaveLength(1);
      const [{ bitmap, backing, output }] = processed;
      expect([bitmap.width, bitmap.height]).toEqual([0, 0]);
      expect([backing.width, backing.height]).toEqual([0, 0]);
      // A processor without an output ownership contract can return a cached canvas.
      expect([output.width, output.height]).toEqual([4, 3]);
      expect(output.data.slice(0, 4)).toEqual(Uint8ClampedArray.of(77, 0, 0, 255));
      expect([hook.source.width, hook.source.height, Array.from(hook.source.data)]).toEqual([6, 4, hook.original]);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('writes only the edited logical cell into the backing, live and after undo/redo', async () => {
    const id = 'raster-backing-live-replay-cell';
    const hook = mount(id);
    try {
      vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((params) => () => {
        const staged = (params as unknown as { bitmap: SoftCanvas }).bitmap;
        const out = new SoftCanvas(3, 2);
        out.data.set(staged.data);
        out.data.set([200, 1, 2, 255], 4); // logical (1,0) -> physical x 2..3, y 0..1
        return [asBitmap(out)];
      });
      await act(async () => {
        expect(
          await hook.result.current.layers.updateLayerByTool({
            id: 'raster',
            toolArgs: args({ toolName: 'brush' }),
          })
        ).toBe(true);
      });
      const expected = hook.original.slice();
      for (const [x, y] of [
        [2, 0],
        [3, 0],
        [2, 1],
        [3, 1],
      ] as const)
        expected.splice((y * 6 + x) * 4, 4, 200, 1, 2, 255);
      const live = current(hook);
      expect(live.dims).toEqual([6, 4]);
      expect(live.pixels).toEqual(expected);
      await act(async () => {
        await hook.result.current.history.undo();
      });
      expect(current(hook).pixels).toEqual(hook.original);
      await act(async () => {
        await hook.result.current.history.redo();
      });
      expect(current(hook).pixels).toEqual(expected);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it.each([
    {
      density: '2x',
      dimensions: [6, 4],
      outputSizes: [
        [0, 0],
        [0, 0],
      ],
    },
    { density: '1x', dimensions: [3, 2], outputSizes: [[3, 2]] },
  ] as const)('keeps only the adopted Eraser raster on $density Redo', async ({ density, dimensions, outputSizes }) => {
    const id = `raster-backing-replay-eraser-scratch-${density}`;
    const hook = mount(id, rasterFixture(dimensions[0], dimensions[1]));
    try {
      await act(async () => {
        expect(
          await hook.result.current.layers.updateLayerByTool({
            id: 'raster',
            toolArgs: args({ toolName: 'eraser' }),
          })
        ).toBe(true);
      });
      const live = current(hook);
      expect(live.pixels).not.toEqual(hook.original);
      await act(async () => {
        await hook.result.current.history.undo();
      });
      expect(current(hook).pixels).toEqual(hook.original);
      softEraser.outputs.length = 0;

      await act(async () => {
        await hook.result.current.history.redo();
      });
      expect(hook.result.current.store.historyIndex).toBe(1);
      expect(current(hook).dims).toEqual(dimensions);
      expect(current(hook).pixels).toEqual(live.pixels);
      expect([hook.source.width, hook.source.height]).toEqual(dimensions);
      expect(Array.from(hook.source.data)).toEqual(hook.original);
      expect(softEraser.outputs.map(({ width, height }) => [width, height])).toEqual(outputSizes);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('measures eraser coverage on an opaque surface of the staged raster size, live and in replay', async () => {
    const id = 'raster-backing-live-replay-eraser';
    const hook = mount(id);
    try {
      const sizes: { phase: string; size: unknown }[] = [];
      let phase = 'live';
      vi.spyOn(toolProcessors.eraser, 'imageProcessor').mockImplementation((params) => () => {
        const input = params as unknown as {
          bitmap: SoftCanvas;
          size: unknown;
        };
        if (input.bitmap.data.every((byte) => byte === 255)) sizes.push({ phase, size: input.size });
        return [asBitmap(input.bitmap)];
      });
      await act(async () => {
        expect(
          await hook.result.current.layers.updateLayerByTool({
            id: 'raster',
            toolArgs: args({ toolName: 'eraser' }),
          })
        ).toBe(true);
      });
      phase = 'replay';
      await act(async () => {
        await hook.result.current.history.undo();
      });
      await act(async () => {
        await hook.result.current.history.redo();
      });
      expect(sizes.some((entry) => entry.phase === 'live')).toBe(true);
      expect(sizes.some((entry) => entry.phase === 'replay')).toBe(true);
      for (const entry of sizes) expect(entry.size, entry.phase).toEqual({ width: 3, height: 2 });
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('moves selected pixels at backing resolution, live and after undo/redo', async () => {
    const id = 'raster-backing-live-replay-selection-move';
    const hook = mount(id);
    try {
      const cell = { x: 0, y: 0, width: 1, height: 1 };
      const rasterMask = { ...encodeRasterSelectionMask(Uint8Array.of(1), 1, 1, cell)!, x: 1, y: 0 };
      act(() =>
        hook.result.current.dispatch({
          type: 'BATCH_UPDATES',
          payload: {
            selections: [{ id: 's', isActive: true, points: [], pos: { x: 11, y: 10, width: 1, height: 1 } }],
          },
        })
      );
      await act(async () => {
        expect(
          await hook.result.current.layers.updateLayerByTool({
            id: 'raster',
            toolArgs: {
              toolName: 'reposition',
              selectionMove: {
                selectionId: 's',
                selection: { points: [], rasterMask, featherRadius: 0, antiAlias: false },
                delta: { x: 0, y: 1 },
                layerBounds: bounds,
                outlineOrigin: { x: 11, y: 11 },
              },
            },
          })
        ).toBe(true);
      });
      // Logical cell (1, 0) is physical x 2..3, y 0..1. Its four distinct pixels land two rows lower.
      const expected = hook.original.slice();
      for (const [x, y] of [
        [2, 0],
        [3, 0],
        [2, 1],
        [3, 1],
      ] as const) {
        expected.splice(((y + 2) * 6 + x) * 4, 4, ...hook.original.slice((y * 6 + x) * 4, (y * 6 + x) * 4 + 4));
        expected.splice((y * 6 + x) * 4, 4, 0, 0, 0, 0);
      }
      expect(current(hook).pixels).toEqual(expected);
      await act(async () => {
        await hook.result.current.history.undo();
      });
      expect(current(hook).pixels).toEqual(hook.original);
      await act(async () => {
        await hook.result.current.history.redo();
      });
      expect(current(hook).pixels).toEqual(expected);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('keeps a trapezoid Transform at logical resolution live and in replay', async () => {
    const id = 'raster-backing-live-replay-trapezoid';
    const hook = mount(id);
    try {
      vi.spyOn(toolProcessors.transform, 'imageProcessor').mockImplementation((params) => () => [
        (params as unknown as { bitmap: BitmapSource }).bitmap,
      ]);
      const trapezoid = args({
        toolName: 'transform',
        rotate: 0,
        mirrorH: false,
        mirrorV: false,
        skewX: 0,
        skewY: 0,
        trapezoid: 0.2,
        resizeX: 100,
        resizeY: 100,
      });
      const errors: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
        errors.push(parts.map(String).join(' '));
      });
      await act(async () => {
        const accepted = await hook.result.current.layers.updateLayerByTool({
          id: 'raster',
          toolArgs: trapezoid,
        });
        expect(accepted, errors.join(' | ')).toBe(true);
      });
      expect(current(hook).dims).toEqual([3, 2]);
      await act(async () => {
        await hook.result.current.history.undo();
      });
      await act(async () => {
        await hook.result.current.history.redo();
      });
      expect(current(hook).dims).toEqual([3, 2]);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });
});
