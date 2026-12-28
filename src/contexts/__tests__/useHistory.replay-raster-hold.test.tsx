/**
 * A replayed layer holds its raster where the live one does (PEWORK-1308). A live commit moves the raster from
 * `tmpCanvas` into `bitmap`; replay used to leave it in `tmpCanvas` only, over the old `bitmap` (or none), so the
 * next thing that dropped the cache, inside replay (a rotated crop) or after it (a move, a resize, a flip, a
 * filter), showed the pixels from before the edit, or nothing.
 *
 * The seeded comparison runs one random timeline twice, with and without undo/redo between its steps.
 * Lives under src/, so no meta-test registration is needed.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { foregroundAdmits } from '../foreground-authority.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayerId } from '../layer-types.ts';
import type { BitmapSource, Selection, Size } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

/** Pixels only: transforms and filters are ignored, so what differs is which raster was read. */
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
    const canvas = { data: this.data, width: this.width, height: this.height };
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
      drawImage(source: unknown, x: number, y: number, width?: number, height?: number) {
        const from = source as { width: number; height: number };
        const bytes = bytesOf(source);
        const w = width ?? from.width;
        const h = height ?? from.height;
        for (let dy = 0; dy < h; dy++)
          for (let dx = 0; dx < w; dx++) {
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
            const at = (Math.floor((dy * from.height) / h) * from.width + Math.floor((dx * from.width) / w)) * 4;
            canvas.data.set(bytes.subarray(at, at + 4), (ty * canvas.width + tx) * 4);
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
/** The bytes of a `SoftCanvas` or of the `createImageBitmap` stub made from one. */
function bytesOf(source: unknown): Uint8ClampedArray {
  const carrier = source as { data?: Uint8ClampedArray; pixels?: Uint8ClampedArray };
  const bytes = carrier.data ?? carrier.pixels;
  if (!bytes) throw new Error('Expected a pixel-bearing source');
  return bytes;
}

const DOC: Size = { width: 40, height: 40 };
const frame = documentFrameFromSize(DOC);
const SOURCE = Array.from({ length: 12 }, (_, i) => [10 + i, 20, 30, 255]).flat();

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), selection: useSelectionHistory() };
}

let mounted: { unmount: () => void; documentId: string }[] = [];

function mount(documentId: string) {
  const source = new SoftCanvas(4, 3);
  source.data.set(SOURCE);
  const layer: Layer = {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source as unknown as BitmapSource,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 5, y: 2, width: 4, height: 3 },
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
            documentSource: { layers, size: DOC, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: DOC, documentFrame: frame, activeLayerId: 'raster', hasImage: true },
      },
    });
  });
  mounted.push({ unmount: hook.unmount, documentId });
  return hook;
}
type Hook = ReturnType<typeof mount>;

const run = async (step: () => unknown) => {
  await act(async () => {
    await step();
  });
};
const tool = (hook: Hook, args: unknown, id: LayerId = 'raster') =>
  run(async () => {
    expect(await hook.result.current.layers.updateLayerByTool({ id, toolArgs: args as ToolArgs })).toBe(true);
  });
const crop = (hook: Hook, angle: number, inset = 0) =>
  run(() => {
    const at = hook.result.current.store.documentFrame!;
    const rect = { x1: at.x + inset, y1: at.y, x2: at.x + at.width, y2: at.y + at.height };
    expect(hook.result.current.layers.applyDocumentCrop(rect, angle)).toBe(true);
  });
/** `steps` entries back and forth again, which leaves the replayed layers in the store. */
const undoRedo = async (hook: Hook, steps = 1) => {
  for (let i = 0; i < steps; i++) await run(() => hook.result.current.history.undo());
  for (let i = 0; i < steps; i++) await run(() => hook.result.current.history.redo());
};

/** Writes one pixel, as recorded in the args, so that replay writes it again: the raster tools share what follows. */
const paint = (hook: Hook, toolName: 'brush' | 'eraser' | 'smudge' | 'paint-bucket', value = 200, index = 0) => {
  vi.spyOn(toolProcessors[toolName], 'imageProcessor').mockImplementation((params) => (args) => {
    const staged = (params as unknown as { bitmap: BitmapSource }).bitmap;
    const written = args as unknown as { value: number; index: number };
    const out = new SoftCanvas(staged.width, staged.height);
    out.data.set(bytesOf(staged));
    out.data.set([written.value, 1, 2, 255], (written.index % (staged.width * staged.height)) * 4);
    return [out as unknown as BitmapSource];
  });
  return tool(hook, { toolName, value, index });
};

const selectionMove = async (hook: Hook) => {
  const committed = createCommittedRectangleSelection({
    id: 's',
    rect: { x1: 5, y1: 2, x2: 6, y2: 5 },
    imageSize: DOC,
  });
  await run(() =>
    hook.result.current.selection.commitSelection(
      { ...committed!, metadata: { featherRadius: 0 } } as Selection,
      'create'
    )
  );
  const sel = hook.result.current.store.selections.find(({ id }) => id === 's')!;
  const at = hook.result.current.store.layers.raster!.pos;
  await tool(hook, {
    toolName: 'reposition',
    selectionMove: {
      selectionId: 's',
      selection: getSelectionProcessorSnapshot(sel, { x: at.x, y: at.y }),
      delta: { x: 2, y: 0 },
      layerBounds: { ...at },
      outlineOrigin: { x: sel.pos.x + 2, y: sel.pos.y },
    },
  });
};

/** What the user has of a layer: its pixels once any cache is dropped, and what is applied over them. */
const state = (hook: Hook, id: LayerId = 'raster') => {
  const layer = hook.result.current.store.layers[id]!;
  const shown = layer.tmpCanvas ?? layer.bitmap;
  return {
    pos: layer.pos,
    kept: layer.bitmap ? Array.from(bytesOf(layer.bitmap)) : null,
    // A cache with its own bounds is a picture of the pixels and the operations, not the pixels.
    shown: layer.presentationBounds || !shown ? null : Array.from(bytesOf(shown)),
    operations: layer.operations.map(({ id: _id, ...operation }) => (void _id, operation)),
  };
};

const move = { toolName: 'reposition', move: { x: 10, y: 20 } };
const resize = { toolName: 'reposition', resize: { x: 1, y: 1, width: 5, height: 4 } };
const flip = { ...defaultSettings.transform, toolName: 'transform', mirrorH: true };
const levels = { ...defaultSettings.levels, toolName: 'levels', brightness: 120 };

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  vi.stubGlobal('createImageBitmap', async (source: SoftCanvas) => ({
    width: source.width,
    height: source.height,
    pixels: source.data.slice(),
    close() {},
  }));
});
afterEach(() => {
  for (const { unmount, documentId } of mounted) {
    unmount();
    getAssetRegistry().disposeDocument(documentId);
  }
  mounted = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('an edit of the pixels, then a rotated crop, through undo and redo', () => {
  it.each(['brush', 'eraser', 'smudge', 'paint-bucket', 'selection move'] as const)('keeps a %s', async (edit) => {
    for (const angle of [90, 17]) {
      const hook = mount(`raster-hold-rotate-${edit}-${angle}`);
      if (edit === 'selection move') await selectionMove(hook);
      else await paint(hook, edit);
      await crop(hook, angle);
      const live = state(hook);
      expect(live.kept).not.toEqual(SOURCE);
      await undoRedo(hook);
      expect(state(hook)).toEqual(live);
    }
  });
});

// On a high-density screen a tool's raster has more pixels than the layer is large.
describe('a high-density layer, turned by a crop', () => {
  it('has the same geometry with and without an undo and redo before the crop', async () => {
    const original = window.devicePixelRatio;
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
    try {
      const turned: unknown[] = [];
      for (const navigate of [false, true]) {
        const hook = mount(`raster-hold-density-${navigate}`);
        vi.spyOn(toolProcessors.draw, 'imageProcessor').mockImplementation(((params: {
            size: Size;
            backingScale?: number;
          }) =>
          () => {
            const scale = params.backingScale ?? 1;
            const out = new SoftCanvas(params.size.width * scale, params.size.height * scale);
            out.data.fill(123);
            return [out as unknown as BitmapSource];
          }) as never);
        await run(() =>
          hook.result.current.layers.createLayerFromTool({
            args: { toolName: 'draw' } as never,
            pos: { x: 10, y: 12, width: 8, height: 4 },
          })
        );
        const id = hook.result.current.store.activeLayerId!;
        if (navigate) await undoRedo(hook);
        await crop(hook, 90);
        const layer = hook.result.current.store.layers[id]!;
        turned.push({ pos: layer.pos, presentationBounds: layer.presentationBounds });
      }
      expect(turned[1]).toEqual(turned[0]);
    } finally {
      Object.defineProperty(window, 'devicePixelRatio', { value: original, configurable: true });
    }
  });
});

describe('an edit that follows undo and redo', () => {
  it.each([
    ['a move', move],
    ['a resize', resize],
    ['a flip', flip],
    ['a filter', levels],
  ] as const)('%s keeps the painted pixels, live and replayed', async (label, args) => {
    const hook = mount(`raster-hold-after-${label}`);
    await paint(hook, 'brush');
    const painted = state(hook).kept;
    await undoRedo(hook);
    await tool(hook, args);
    expect(state(hook).kept).toEqual(painted);
    await undoRedo(hook);
    expect(state(hook).kept).toEqual(painted);
  });

  it.each(['blank', 'draw', 'brush', 'pencil'] as const)('a move keeps a %s layer', async (kind) => {
    const hook = mount(`raster-hold-new-${kind}`);
    if (kind !== 'blank') {
      vi.spyOn(toolProcessors[kind], 'imageProcessor').mockImplementation(((params: { size: Size }) => () => {
        const out = new SoftCanvas(params.size.width, params.size.height);
        out.data.fill(123);
        return [out as unknown as BitmapSource];
      }) as never);
    }
    const pos = { x: 0, y: 0, width: 3, height: 3 };
    await run(() => {
      if (kind === 'blank') hook.result.current.layers.createBlankLayer({ color: 'white', opacity: 1, pos });
      else hook.result.current.layers.createLayerFromTool({ args: { toolName: kind } as never, pos });
    });
    const id = hook.result.current.store.activeLayerId!;
    const made = state(hook, id).kept;
    expect(made).not.toBeNull();
    await undoRedo(hook);
    await tool(hook, move, id);
    expect(state(hook, id).shown).toEqual(made);
  });

  it('a rotated crop keeps the flip that was already applied', async () => {
    const hook = mount('raster-hold-flip-rotate');
    await paint(hook, 'brush');
    await tool(hook, flip);
    await undoRedo(hook);
    await crop(hook, 90);
    const layer = hook.result.current.store.layers.raster!;
    expect(layer.operations).toHaveLength(2);
    // Bounds would tell the renderer that the cache already shows both.
    expect(layer.presentationBounds).toBeNull();
  });
});

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STEPS = ['brush', 'smudge', 'move', 'resize', 'flip', 'filter', 'rotate', 'crop'] as const;

async function timeline(seed: number, navigate: boolean) {
  const hook = mount(`raster-hold-seed-${seed}-${navigate}`);
  const steps = rng(seed);
  const navigation = rng(seed + 1000);
  const names: string[] = [];
  const length = 3 + Math.floor(steps() * 4);
  for (let i = 0; i < length; i++) {
    const step = STEPS[Math.floor(steps() * STEPS.length)]!;
    const value = 100 + Math.floor(steps() * 150);
    names.push(step);
    if (step === 'brush' || step === 'smudge') await paint(hook, step, value, i);
    else if (step === 'move') await tool(hook, { toolName: 'reposition', move: { x: value % 7, y: i } });
    else if (step === 'resize')
      await tool(hook, { toolName: 'reposition', resize: { x: 1, y: 1, width: 3 + (value % 4), height: 3 + (i % 3) } });
    else if (step === 'flip') await tool(hook, flip);
    else if (step === 'filter') await tool(hook, levels);
    else if (step === 'rotate') await crop(hook, value % 2 ? 90 : 180);
    else await crop(hook, 0, 1);
    if (navigate && navigation() < 0.6) await undoRedo(hook, 1 + Math.floor(navigation() * (i + 1)));
  }
  const reached = state(hook);
  await undoRedo(hook, length);
  return { names, reached, replayed: state(hook) };
}

/** `shown` is left out where either side draws a cache with its own bounds. */
function expectSame(got: ReturnType<typeof state>, want: ReturnType<typeof state>, context: string) {
  const comparable = got.shown !== null && want.shown !== null;
  expect({ ...got, shown: comparable ? got.shown : null }, context).toEqual({
    ...want,
    shown: comparable ? want.shown : null,
  });
}

describe('random timelines against a session that never navigates', () => {
  it('keeps the same layer with undo and redo between the steps', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const straight = await timeline(seed, false);
      const navigated = await timeline(seed, true);
      const context = `seed ${seed}: ${straight.names.join(', ')}`;
      expectSame(navigated.reached, straight.reached, `${context} (with undo/redo between steps)`);
      expectSame(straight.replayed, straight.reached, `${context} (replayed)`);
      expectSame(navigated.replayed, straight.reached, `${context} (navigated, then replayed)`);
    }
  }, 120_000);
});

// A text or shape layer is created by replay too, and takes raster edits like any other.
describe.each(['shape', 'text'] as const)('a %s layer edited with the brush, through undo and redo', (kind) => {
  const added = async (documentId: string) => {
    const hook = mount(documentId);
    vi.spyOn(toolProcessors[kind], 'imageProcessor').mockImplementation(((params: {
        size: Size;
        backingScale?: number;
      }) =>
      () => {
        const scale = params.backingScale ?? 1;
        const out = new SoftCanvas(params.size.width * scale, params.size.height * scale);
        out.data.fill(90);
        return [out as unknown as BitmapSource];
      }) as never);
    await run(() =>
      hook.result.current.layers.createLayerFromTool({
        args: { toolName: kind, ...(kind === 'text' ? { text: 'a' } : {}) } as unknown as ToolArgs,
        pos: { x: 6, y: 5, width: 6, height: 5 },
      })
    );
    return { hook, id: hook.result.current.store.activeLayerId! };
  };
  const rasterOf = (hook: Hook, id: LayerId) => {
    const layer = hook.result.current.store.layers[id]!;
    const raster = layer.tmpCanvas ?? layer.bitmap;
    return raster ? { width: raster.width, height: raster.height, bytes: Array.from(bytesOf(raster)) } : null;
  };
  const brush = (hook: Hook, id: LayerId) => {
    vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((params) => () => {
      const staged = (params as unknown as { bitmap: BitmapSource }).bitmap;
      const out = new SoftCanvas(staged.width, staged.height);
      out.data.set(bytesOf(staged));
      out.data.set([200, 1, 2, 255], 0);
      return [out as unknown as BitmapSource];
    });
    return tool(hook, { toolName: 'brush' }, id);
  };

  it.each([0, 90])('keeps the stroke after a crop turned %i degrees', async (angle) => {
    const { hook, id } = await added(`raster-hold-${kind}-stroke-${angle}`);
    await crop(hook, angle, 1);
    await brush(hook, id);
    const live = rasterOf(hook, id);
    expect(live?.bytes.slice(0, 4)).toEqual([200, 1, 2, 255]);

    await undoRedo(hook);

    expect(rasterOf(hook, id)).toEqual(live);
  });

  it('accepts a stroke after undo and redo of a turned crop', async () => {
    const { hook, id } = await added(`raster-hold-${kind}-accepts`);
    await crop(hook, 90);
    await undoRedo(hook);

    await brush(hook, id);

    expect(rasterOf(hook, id)?.bytes.slice(0, 4)).toEqual([200, 1, 2, 255]);
  });

  it('is not enlarged by a turned crop that follows undo and redo on a high-density screen', async () => {
    const original = window.devicePixelRatio;
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
    try {
      const { hook, id } = await added(`raster-hold-${kind}-density`);
      await undoRedo(hook);

      await crop(hook, 90);

      // Still the raster it was drawn with, turned by the operation and by nothing else.
      expect(rasterOf(hook, id)).toMatchObject({ width: 12, height: 10 });
      expect(hook.result.current.store.layers[id]!.presentationBounds).toBeNull();
    } finally {
      Object.defineProperty(window, 'devicePixelRatio', { value: original, configurable: true });
    }
  });
});

describe('History admission while Open holds physical custody', () => {
  it.each(['undo', 'redo', 'row'] as const)(
    'refuses %s before raster replay starts and preserves accepted state',
    async (command) => {
      const hook = mount(`history-held-open-${command}`);
      await paint(hook, 'brush', 110, 0);
      await paint(hook, 'brush', 120, 1);
      if (command === 'redo') await run(() => hook.result.current.history.undo());
      const before = hook.result.current.store;
      const acceptedPixels = bytesOf(before.layers.raster!.bitmap).slice();
      const target = command === 'redo' ? 2 : 1;
      const navigate = () =>
        command === 'row' ? hook.result.current.history.resetHistoryTo(target) : hook.result.current.history[command]();
      const processor = vi.mocked(toolProcessors.brush.imageProcessor);
      processor.mockClear();
      const lane = createOpenDecodeLane(
        vi.fn(),
        {
          dropped: vi.fn(),
          busy: vi.fn(),
          started: vi.fn(),
          idle: vi.fn(),
        },
        openPhysicalScope()
      );
      const finish = lane.begin(lane.reserve(), 'held.png');
      expect(finish).not.toBeNull();
      let processorCallsWhileHeld: number;
      try {
        expect(foregroundAdmits()).toBe(false);
        await run(navigate);
        const after = hook.result.current.store;
        expect(after.historyIndex).toBe(before.historyIndex);
        expect(after.branchRevision).toBe(before.branchRevision);
        expect(after.history).toBe(before.history);
        expect(after.layers).toBe(before.layers);
        expect(after.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
        expect(bytesOf(after.layers.raster!.bitmap)).toEqual(acceptedPixels);
        processorCallsWhileHeld = processor.mock.calls.length;
      } finally {
        finish?.();
      }
      expect(foregroundAdmits()).toBe(true);
      processor.mockClear();
      await run(navigate);
      expect(hook.result.current.store.historyIndex).toBe(target);
      expect(processor.mock.calls.length).toBeGreaterThan(0);
      expect(processorCallsWhileHeld, 'legacy raster processor calls during Open custody').toBe(0);
    }
  );
});

describe('History toggling while Open holds physical custody (PEWORK-1629)', () => {
  it('refuses a row toggle before the timeline is recomputed or a raster processor starts, and works once the custody ends', async () => {
    const hook = mount('history-held-open-toggle');
    await paint(hook, 'brush', 110, 0);
    await paint(hook, 'brush', 120, 1);
    const before = hook.result.current.store;
    const row = before.history[1]!;
    expect(row.disabled).toBeFalsy();
    const processor = vi.mocked(toolProcessors.brush.imageProcessor);
    processor.mockClear();
    const lane = createOpenDecodeLane(
      vi.fn(),
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
      openPhysicalScope()
    );
    const finish = lane.begin(lane.reserve(), 'held.png');
    expect(finish).not.toBeNull();
    try {
      await run(() => hook.result.current.history.toggleDisabled(row.id));
      const after = hook.result.current.store;
      expect(after.history).toBe(before.history);
      expect(after.historyIndex).toBe(before.historyIndex);
      expect(after.branchRevision).toBe(before.branchRevision);
      expect(after.layers).toBe(before.layers);
      expect(processor.mock.calls.length).toBe(0);
    } finally {
      finish?.();
    }
    await run(() => hook.result.current.history.toggleDisabled(row.id));
    expect(hook.result.current.store.history.find((item) => item.id === row.id)?.disabled).toBe(true);
  });

  it('is admitted when nothing decodes, so an idle editor behaves as before', async () => {
    const hook = mount('history-idle-navigation');
    await paint(hook, 'brush', 110, 0);
    await paint(hook, 'brush', 120, 1);
    expect(foregroundAdmits()).toBe(true);
    await run(() => hook.result.current.history.undo());
    expect(hook.result.current.store.historyIndex).toBe(1);
  });
});
