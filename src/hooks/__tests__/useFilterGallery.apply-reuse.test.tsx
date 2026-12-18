import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers, type ExpectedLayerPreview } from '../../contexts/useLayer.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { resetWebGL2FilterRunnerForTests } from '../../filters/webgl2-filter-runner.ts';
import { HIDE_LAYER_ACTION, LOCK_LAYER_ACTION, TOOL_ACTION, UNLOCK_LAYER_ACTION } from '../../util/constants.ts';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import type { FilterToolArgs } from '../../tools/filter.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import type { Selection } from '../../contexts/general-types.ts';
import type { LayerPreviewRecord } from '../../contexts/layer-types.ts';
import { createMockCanvasContext } from '../../__tests__/fixtures/canvas.ts';
import { useFilterGallery } from '../useFilterGallery.ts';
import { discardFilterGalleryDrafts } from '../filter-gallery-draft.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';

/**
 * PEWORK-265: Filter Gallery Apply publishes the preview record its draft owns instead of running
 * the processor again, and computes once only when a valid Apply has no record it may reuse.
 *
 * Unlike `useFilterGallery.draft-store.test.tsx`, the REAL `filter` processor runs here, on canvases
 * that keep their pixels (`PixelCanvas`; jsdom has no GPU, so the runner is the oracle stand-in of
 * `oracle-webgl2-runner.ts`, since Invert runs on the GPU only, PEWORK-1027), through the real `StoreProvider`, `useLayers` and `useHistory`. The processor is
 * wrapped, not replaced: every call that reaches it is counted, whoever made it (preview, Apply,
 * undo or redo replay), and it returns exactly what the real one returns. So "Apply made 0 processor
 * calls" is a count, and "the committed bytes equal the computed result" compares bytes the real
 * processor produced with bytes written down independently in this file.
 *
 * Every rejected Apply is a delayed callback from a scope that has moved on. It is judged by what it
 * leaves behind: its result, the processor count, the preview slots (by identity), the history (by
 * identity) and every layer's bytes. The exact current preview is the control beside it.
 */

vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  const { oracleWebGL2Runner } = await import('../../__tests__/fixtures/oracle-webgl2-runner.ts');
  return { ...actual, getWebGL2FilterRunner: () => oracleWebGL2Runner(actual) };
});

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

/**
 * The selection's coverage as a rectangle read from the first contour, 255 inside and 0 outside,
 * so the expected bytes below are the plain rectangle and not a rasterizer's opinion of it.
 */
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  createSelectionAlphaMask: (
    selection: { points?: { x: number; y: number }[][] } | { x: number; y: number }[][],
    size: { width: number; height: number }
  ) => {
    const contour = (Array.isArray(selection) ? selection : (selection.points ?? []))[0] ?? [];
    const xs = contour.map((point) => point.x);
    const ys = contour.map((point) => point.y);
    const mask = new Uint8Array(size.width * size.height);
    for (let y = 0; y < size.height; y++) {
      for (let x = 0; x < size.width; x++) {
        const inside = x >= Math.min(...xs) && x < Math.max(...xs) && y >= Math.min(...ys) && y < Math.max(...ys);
        mask[y * size.width + x] = inside ? 255 : 0;
      }
    }
    return mask;
  },
}));

const SIZE = { width: 6, height: 4 };

/** A raster that keeps its pixels once it has been promoted from a canvas to a bitmap. */
class PixelBitmap {
  readonly width: number;
  readonly height: number;
  readonly buffer: Uint8ClampedArray;
  constructor(width: number, height: number, buffer: Uint8ClampedArray) {
    this.width = width;
    this.height = height;
    this.buffer = buffer;
  }
  close() {}
}

type PixelSource = { buffer?: Uint8ClampedArray };

/** An `OffscreenCanvas` whose 2D context really holds, copies and returns its pixels. */
class PixelCanvas {
  readonly width: number;
  readonly height: number;
  buffer: Uint8ClampedArray;
  private readonly ctx: Record<string, unknown>;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.buffer = new Uint8ClampedArray(this.width * this.height * 4);
    this.ctx = {
      ...createMockCanvasContext({ width: this.width, height: this.height }),
      drawImage: (source: PixelSource) => {
        if (source.buffer) this.buffer = source.buffer.slice();
      },
      getImageData: () => ({ data: this.buffer.slice(), width: this.width, height: this.height }),
      putImageData: (image: { data: Uint8ClampedArray }) => this.buffer.set(image.data),
    };
  }

  getContext(kind: string) {
    return kind === '2d' ? this.ctx : null;
  }

  transferToImageBitmap() {
    return new PixelBitmap(this.width, this.height, this.buffer.slice());
  }
}

/** A deterministic, non-uniform RGBA8 raster with partly transparent pixels, one per `seed`. */
function photo(seed: number): PixelCanvas {
  const canvas = new PixelCanvas(SIZE.width, SIZE.height);
  let state = (0x9e3779b9 ^ Math.imul(seed + 1, 0x85ebca6b)) >>> 0;
  for (let i = 0; i < canvas.buffer.length; i++) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    canvas.buffer[i] = state & 0xff;
  }
  // Fully transparent and fully opaque pixels beside the random partial alphas.
  canvas.buffer[3] = 0;
  canvas.buffer[7] = 255;
  return canvas;
}

/** Colour inverted, alpha kept, hidden colour included: Invert, written out. */
const inverted = (bytes: readonly number[], inside?: (x: number, y: number) => boolean): number[] =>
  bytes.map((value, index) => {
    if (index % 4 === 3) return value;
    const pixel = Math.floor(index / 4);
    return !inside || inside(pixel % SIZE.width, Math.floor(pixel / SIZE.width)) ? 255 - value : value;
  });

const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };
const twiceStack: FilterStack = {
  version: 1,
  filters: [
    { id: 'f1', type: 'adjustment.invert', enabled: true },
    { id: 'f2', type: 'adjustment.invert', enabled: true },
  ],
};
const hiddenSecondStack: FilterStack = {
  version: 1,
  filters: [
    { id: 'f1', type: 'adjustment.invert', enabled: true },
    { id: 'f2', type: 'adjustment.invert', enabled: false },
  ],
};
const lift: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.7],
    [1, 1],
  ],
};
const curves = { toolName: 'curves', curves: lift } as ToolArgs;

function useHarness(withGallery: boolean) {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  // Hooks run in a fixed order: the gallery is always called, and `withGallery` only says whether
  // the test owns the slot through it or drives the writer directly.
  const gallery = useFilterGallery();
  return { store, dispatch, layers, history, gallery: withGallery ? gallery : null };
}
type Harness = { current: ReturnType<typeof useHarness> };
type Apply = (stack: FilterStack) => Promise<RasterCommandResult>;

/** Every `filter` processor run that reached the real processor, in order, with the args it ran. */
const runs: unknown[] = [];
let filterSpy: MockInstance | null = null;

beforeEach(() => {
  runs.length = 0;
  clearCommandStatus();
  resetWebGL2FilterRunnerForTests();
  vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: PixelSource & { width: number; height: number }) => {
      const bytes = source.buffer ? source.buffer.slice() : new Uint8ClampedArray(source.width * source.height * 4);
      return new PixelBitmap(source.width, source.height, bytes);
    })
  );
  const real = toolProcessors.filter.imageProcessor;
  filterSpy = vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation((params) => {
    const inner = real(params);
    return (args) => {
      runs.push(args);
      return inner(args);
    };
  });
});

afterEach(() => {
  filterSpy?.mockRestore();
  vi.unstubAllGlobals();
  resetWebGL2FilterRunnerForTests();
  clearCommandStatus();
});

/** A photo opened as the Background (seed 1) with a photo layer above it (seed 2); `activeId` is active. */
async function mountPhoto(options: { withGallery?: boolean; active?: 'layer' | 'background' } = {}) {
  const { withGallery = true, active = 'layer' } = options;
  const { result } = renderHook(() => useHarness(withGallery), { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  await openDocument(result, 1);
  const background = Object.keys(result.current.store.layers)[0]!;
  const a = await addLayer(result, 2);
  act(() => {
    result.current.layers.setActiveLayer(active === 'layer' ? a : background);
  });
  return { result, background, a, activeId: active === 'layer' ? a : background };
}

/** `File ▸ Open`: the photo becomes the Background of a new document. */
async function openDocument(result: Harness, seed: number) {
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: photo(seed) as unknown as ImageBitmap, name: `photo-${seed}.png`, size: SIZE, isBedrock: true },
      true
    );
  });
}

/** A photo layer above the document's layers; returns its id. */
async function addLayer(result: Harness, seed: number): Promise<string> {
  const before = new Set(Object.keys(result.current.store.layers));
  await act(async () => {
    const created = await result.current.layers.createLayerFromBitmap({
      bitmap: photo(seed) as unknown as ImageBitmap,
      name: `layer-${seed}.png`,
      pos: { x: 0, y: 0, ...SIZE },
    });
    expect(created).toBe(true);
  });
  const added = Object.keys(result.current.store.layers).filter((id) => !before.has(id));
  expect(added).toHaveLength(1);
  return added[0]!;
}

/** The pixels a layer shows now: its raster's bytes. */
const bytesOf = (result: Harness, id: string): number[] => {
  const layer = result.current.store.layers[id]!;
  const raster = (layer.tmpCanvas ?? layer.bitmap) as unknown as PixelSource | null;
  if (!raster?.buffer) throw new Error(`layer ${id} shows no pixel-keeping raster`);
  return [...raster.buffer];
};
const rasterOf = (result: Harness, id: string) => {
  const layer = result.current.store.layers[id]!;
  return (layer.tmpCanvas ?? layer.bitmap) as unknown as PixelSource;
};
const slotOf = (result: Harness, id: string): LayerPreviewRecord | undefined =>
  result.current.store.previewLayers.current[id];
const recordBytes = (record: LayerPreviewRecord): number[] => [
  ...(record.layer.tmpCanvas as unknown as PixelSource).buffer!,
];
const actions = (result: Harness) =>
  result.current.store.history.map((entry) => [entry.actionName, entry.layerId] as const);
/** The history rows the filter wrote, as `[action, layer]`. */
const filterStates = (result: Harness) => actions(result).filter(([action]) => action === TOOL_ACTION);
const codeOf = (result: RasterCommandResult) => (result.ok ? null : result.refusal.code);

function preview(result: Harness, stack = invertStack): RasterCommandResult {
  let previewed!: RasterCommandResult;
  act(() => {
    previewed = result.current.gallery!.previewStack(stack);
  });
  return previewed;
}

async function applyWith(apply: Apply, stack = invertStack): Promise<RasterCommandResult> {
  let applied!: RasterCommandResult;
  await act(async () => {
    applied = await apply(stack);
  });
  return applied;
}

async function undo(result: Harness) {
  await act(async () => {
    await result.current.history.undo();
  });
}

async function redo(result: Harness) {
  await act(async () => {
    await result.current.history.redo();
  });
}

/** Everything a rejected Apply must leave exactly as it found it. */
function snapshot(result: Harness) {
  const { layers, history, previewLayers } = result.current.store;
  return {
    runs: runs.length,
    history: [...history],
    slots: { ...previewLayers.current },
    bytes: Object.fromEntries(Object.keys(layers).map((id) => [id, bytesOf(result, id)])),
  };
}

function expectUnchanged(result: Harness, before: ReturnType<typeof snapshot>) {
  const after = snapshot(result);
  expect(after.runs, 'no processor call').toBe(before.runs);
  expect(after.history.length, 'no history state').toBe(before.history.length);
  after.history.forEach((entry, index) => expect(entry).toBe(before.history[index]));
  expect(Object.keys(after.slots).sort(), 'the same preview slots').toEqual(Object.keys(before.slots).sort());
  for (const [id, record] of Object.entries(before.slots)) expect(after.slots[id], `slot ${id}`).toBe(record);
  expect(after.bytes, 'no pixel').toEqual(before.bytes);
}

const REJECTED = ['nothing-to-apply', 'pending-preview'];

/** A delayed Apply: judged by its result and by what it leaves behind. */
async function expectRejected(result: Harness, apply: Apply, stack = invertStack) {
  const before = snapshot(result);
  const applied = await applyWith(apply, stack);
  expect(applied.ok).toBe(false);
  expect(REJECTED).toContain(codeOf(applied));
  expectUnchanged(result, before);
}

/** The exact current preview's Apply: no processor call, one history state, the preview's own bytes. */
async function expectReusedCommit(result: Harness, layerId: string, apply: Apply, stack = invertStack) {
  const record = slotOf(result, layerId)!;
  expect(record, 'the current preview is in its slot').toBeDefined();
  const bytes = recordBytes(record);
  const history = actions(result);
  const before = runs.length;
  expect(await applyWith(apply, stack)).toEqual({ ok: true });
  expect(runs.length, 'Apply made no processor call').toBe(before);
  expect(actions(result), 'exactly one history state').toEqual([...history, [TOOL_ACTION, layerId]]);
  expect(slotOf(result, layerId)).toBeUndefined();
  expect(bytesOf(result, layerId), 'the committed bytes are the preview’s').toEqual(bytes);
}

describe('Apply publishes the preview the draft owns', () => {
  describe.each([
    ['a layer above the Background', 'layer' as const],
    ['the Background, edited in place', 'background' as const],
  ])('on %s', (_label, active) => {
    it('makes 0 processor calls, records one history state, and commits the bytes the processor computed', async () => {
      const { result, activeId } = await mountPhoto({ active });
      const original = bytesOf(result, activeId);
      const history = actions(result);

      expect(preview(result)).toEqual({ ok: true });
      expect(runs, 'the preview ran the processor once').toEqual([{ toolName: 'filter', stack: invertStack }]);
      const record = slotOf(result, activeId)!;
      const previewed = recordBytes(record);
      expect(previewed, 'the preview shows the inverted photo').toEqual(inverted(original));
      expect(previewed).not.toEqual(original);

      expect(await applyWith(result.current.gallery!.applyStack)).toEqual({ ok: true });

      expect(runs, 'Apply made 0 processor calls').toHaveLength(1);
      expect(actions(result)).toEqual([...history, [TOOL_ACTION, activeId]]);
      expect(result.current.store.history.at(-1)!.args).toEqual({ toolName: 'filter', stack: invertStack });
      expect(slotOf(result, activeId)).toBeUndefined();
      expect(bytesOf(result, activeId), 'the committed bytes are the preview’s').toEqual(previewed);
      expect(bytesOf(result, activeId), 'and the independently computed inversion').toEqual(inverted(original));
      expect(result.current.store.layers[activeId]!.isBedrock, 'the layer keeps its kind').toBe(
        active === 'background'
      );
    });

    it('replays the same bytes: undo restores the photo, redo computes the stored args to the committed bytes', async () => {
      const { result, activeId } = await mountPhoto({ active });
      const original = bytesOf(result, activeId);
      preview(result);
      await applyWith(result.current.gallery!.applyStack);
      const committed = bytesOf(result, activeId);
      const runsAtApply = runs.length;

      await undo(result);
      expect(bytesOf(result, activeId), 'undo shows the original photo').toEqual(original);
      await redo(result);

      expect(runs.length, 'redo replays the stored args through the processor').toBeGreaterThan(runsAtApply);
      expect(runs.at(-1)).toEqual({ toolName: 'filter', stack: invertStack });
      expect(bytesOf(result, activeId), 'redo reproduces the committed bytes').toEqual(committed);
      expect(bytesOf(result, activeId)).toEqual(inverted(original));
    });
  });

  it('does it again on the next draft: the second Apply reuses its own, new preview', async () => {
    const { result, a } = await mountPhoto();
    const original = bytesOf(result, a);
    preview(result);
    await applyWith(result.current.gallery!.applyStack);

    expect(preview(result)).toEqual({ ok: true });
    const second = slotOf(result, a)!;
    expect(recordBytes(second), 'computed from the committed inversion').toEqual(original);
    const before = runs.length;
    expect(await applyWith(result.current.gallery!.applyStack)).toEqual({ ok: true });

    expect(runs.length).toBe(before);
    expect(bytesOf(result, a)).toEqual(original);
    expect(filterStates(result)).toHaveLength(2);
  });

  it('a second Apply from the same render, delivered after the first, is rejected', async () => {
    const { result, a } = await mountPhoto();
    preview(result);
    const apply = result.current.gallery!.applyStack;
    expect(await applyWith(apply)).toEqual({ ok: true });

    await expectRejected(result, apply);
    // From a fresh render it is no draft at all.
    await expectRejected(result, result.current.gallery!.applyStack);
    expect(filterStates(result)).toEqual([[TOOL_ACTION, a]]);
  });

  it('two Applies in the same turn commit once', async () => {
    const { result, a } = await mountPhoto();
    preview(result);
    const apply = result.current.gallery!.applyStack;
    const original = bytesOf(result, a);
    const settled: RasterCommandResult[] = [];
    await act(async () => {
      settled.push(...(await Promise.all([apply(invertStack), apply(invertStack)])));
    });

    expect(settled.filter((entry) => entry.ok)).toHaveLength(1);
    expect(runs).toHaveLength(1);
    expect(filterStates(result)).toHaveLength(1);
    expect(bytesOf(result, a)).toEqual(inverted(original));
  });

  it('applies only the stack it previewed', async () => {
    const { result } = await mountPhoto();
    preview(result);
    await expectRejected(result, result.current.gallery!.applyStack, twiceStack);
    expect(slotOf(result, result.current.store.activeLayerId!)).toBeDefined();
  });
});

describe('bytes with and without reuse', () => {
  type Mode = 'reuse' | 'recompute';
  type ArgSet = Readonly<{
    label: string;
    stack: FilterStack;
    rect?: { x0: number; y0: number; x1: number; y1: number };
    /** The columns of the layer that change, written down from the filter's definition. */
    inside?: (x: number, y: number) => boolean;
  }>;
  const ARG_SETS: readonly ArgSet[] = [
    { label: 'one Invert', stack: invertStack },
    { label: 'two Inverts, the identity', stack: twiceStack },
    { label: 'an Invert and a hidden one', stack: hiddenSecondStack },
    {
      label: 'one Invert inside a selection',
      stack: invertStack,
      rect: { x0: 1, y0: 1, x1: 4, y1: 3 },
      inside: (x, y) => x >= 1 && x < 4 && y >= 1 && y < 3,
    },
    {
      label: 'two Inverts inside a selection',
      stack: twiceStack,
      rect: { x0: 2, y0: 0, x1: 6, y1: 2 },
      inside: () => false,
    },
  ];

  const selectionOf = (rect: NonNullable<ArgSet['rect']>): Selection => ({
    id: 'sel-1',
    points: [
      [
        { x: rect.x0, y: rect.y0 },
        { x: rect.x1, y: rect.y0 },
        { x: rect.x1, y: rect.y1 },
        { x: rect.x0, y: rect.y1 },
      ],
    ],
    isActive: true,
    pos: { x: 0, y: 0, width: SIZE.width, height: SIZE.height },
    lifecycle: 'committed',
    geometry: 'rectangle',
  });

  function select(result: Harness, selection: Selection | null) {
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { selections: selection ? [selection] : [], activeSelectionId: selection?.id ?? null },
      });
    });
  }

  /** One full run: preview, Apply (with the preview's raster, or after losing it), undo, redo. */
  async function runScenario(set: ArgSet, mode: Mode) {
    const { result, a } = await mountPhoto();
    const original = bytesOf(result, a);
    if (set.rect) select(result, selectionOf(set.rect));
    expect(preview(result, set.stack)).toEqual({ ok: true });
    const entry = slotOf(result, a)!;
    const previewed = recordBytes(entry);
    // The cache a still-valid draft can lose: the record, its ownership and its args stay.
    if (mode === 'recompute') Object.assign(entry.layer, { tmpCanvas: null });
    const beforeApply = runs.length;
    expect(await applyWith(result.current.gallery!.applyStack, set.stack)).toEqual({ ok: true });
    const applyRuns = runs.length - beforeApply;
    const committed = bytesOf(result, a);
    const args = result.current.store.history.at(-1)!.args;
    await undo(result);
    const afterUndo = bytesOf(result, a);
    await redo(result);
    const afterRedo = bytesOf(result, a);
    return { original, previewed, applyRuns, committed, args, afterUndo, afterRedo };
  }

  const expectedBytes = (set: ArgSet, original: number[]) => {
    const active = set.stack.filters.filter((entry) => entry.enabled).length;
    return active % 2 === 1 ? inverted(original, set.inside) : original;
  };

  it.each(ARG_SETS)('$label: reuse and recompute commit, undo and redo identical bytes', async (set) => {
    const reuse = await runScenario(set, 'reuse');
    runs.length = 0;
    const recompute = await runScenario(set, 'recompute');

    expect(reuse.applyRuns, 'reuse: Apply made no processor call').toBe(0);
    expect(recompute.applyRuns, 'recompute: Apply ran the processor once').toBe(1);
    for (const run of [reuse, recompute]) {
      expect(run.committed, 'the committed bytes are the written-out result').toEqual(expectedBytes(set, run.original));
      expect(run.previewed, 'the preview showed them').toEqual(run.committed);
      expect(run.afterUndo, 'undo is the original').toEqual(run.original);
      expect(run.afterRedo, 'redo replays to the committed bytes').toEqual(run.committed);
    }
    // Same photo (same seed), same args: the two runs agree on everything.
    expect(recompute.committed).toEqual(reuse.committed);
    expect(recompute.afterRedo).toEqual(reuse.afterRedo);
    expect(recompute.args, 'the same args reach history').toEqual(reuse.args);
    expect(reuse.args).toMatchObject({ toolName: 'filter' });
    if (set.rect) expect(reuse.args).toHaveProperty('selection');
  });

  it('a selection that changed after the preview is a cache miss: one recomputation with the new selection', async () => {
    const { result, a } = await mountPhoto();
    const original = bytesOf(result, a);
    select(result, selectionOf({ x0: 1, y0: 1, x1: 4, y1: 3 }));
    preview(result);
    select(result, selectionOf({ x0: 0, y0: 0, x1: 2, y1: 2 }));
    const before = runs.length;

    expect(await applyWith(result.current.gallery!.applyStack)).toEqual({ ok: true });

    expect(runs.length - before, 'the stale preview was not published; Apply computed once').toBe(1);
    expect(bytesOf(result, a)).toEqual(inverted(original, (x, y) => x < 2 && y < 2));
    expect(result.current.store.history.at(-1)!.args).toMatchObject({ toolName: 'filter' });
    expect(filterStates(result)).toHaveLength(1);
    expect(slotOf(result, a)).toBeUndefined();
  });

  it('a history state recorded after the preview is a cache miss: one recomputation, the same bytes', async () => {
    const { result, a, background } = await mountPhoto();
    const original = bytesOf(result, a);
    preview(result);
    const previewed = recordBytes(slotOf(result, a)!);
    act(() => {
      result.current.layers.toggleVisibility(background);
    });
    expect(actions(result).at(-1)).toEqual([HIDE_LAYER_ACTION, background]);
    expect(slotOf(result, a), 'the draft keeps previewing').toBeDefined();
    const before = runs.length;

    expect(await applyWith(result.current.gallery!.applyStack)).toEqual({ ok: true });

    expect(runs.length - before).toBe(1);
    expect(bytesOf(result, a)).toEqual(previewed);
    expect(bytesOf(result, a)).toEqual(inverted(original));
    expect(filterStates(result)).toHaveLength(1);
  });

  it.each([
    ['no raster', { tmpCanvas: null }],
    ['an empty raster', { tmpCanvas: { width: 0, height: 0 } }],
    ['a zero-width raster', { tmpCanvas: { width: 0, height: SIZE.height } }],
    ['a zero-height raster', { tmpCanvas: { width: SIZE.width, height: 0 } }],
  ])('a still-owned preview with %s recomputes exactly once and commits one state', async (_label, lost) => {
    const { result, a } = await mountPhoto();
    const original = bytesOf(result, a);
    const history = actions(result);
    preview(result);
    Object.assign(slotOf(result, a)!.layer, lost);
    const before = runs.length;

    expect(await applyWith(result.current.gallery!.applyStack)).toEqual({ ok: true });

    expect(runs.length - before).toBe(1);
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    expect(bytesOf(result, a)).toEqual(inverted(original));
    expect(slotOf(result, a)).toBeUndefined();
  });
});

describe('a delayed Apply from a scope that has moved on', () => {
  /**
   * Each case leaves the document with an exact current preview where one can exist (`current`),
   * and hands back the Apply of the scope that has gone (`old`). The old one is delivered after the
   * current preview is in place, which is when a stale callback could do harm: by publishing it or
   * by computing on the layer that is active now.
   */
  type Scope = Readonly<{
    old: Apply;
    /** The layer holding the exact current preview, when the case has one. */
    current: string | null;
    /** The stack that current preview shows. */
    stack?: FilterStack;
    result: Harness;
  }>;

  const CASES: readonly (readonly [string, () => Promise<Scope>])[] = [
    [
      'the draft was closed with Cancel and a new draft opened on the same layer',
      async () => {
        const { result, a } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        act(() => result.current.gallery!.cancelPreview());
        expect(slotOf(result, a)).toBeUndefined();
        preview(result);
        return { old, current: a, result };
      },
    ],
    [
      'the draft was replaced by a preview of another stack on the same layer',
      async () => {
        const { result, a } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        preview(result, twiceStack);
        return { old, current: a, stack: twiceStack, result };
      },
    ],
    [
      'the document was replaced by a new one',
      async () => {
        const { result } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        await openDocument(result, 7);
        const background = result.current.store.activeLayerId!;
        preview(result);
        expect(slotOf(result, background)).toBeDefined();
        return { old, current: background, result };
      },
    ],
    [
      'another layer was selected',
      async () => {
        const { result, background } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        act(() => result.current.layers.setActiveLayer(background));
        preview(result);
        return { old, current: background, result };
      },
    ],
    [
      'the layer was deleted',
      async () => {
        const { result, a, background } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        act(() => result.current.layers.removeLayer(a));
        expect(result.current.store.layers[a]).toBeUndefined();
        act(() => result.current.layers.setActiveLayer(background));
        preview(result);
        return { old, current: background, result };
      },
    ],
    [
      'a same-id layer replaced the layer',
      async () => {
        const { result, a } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        const layer = result.current.store.layers[a]!;
        act(() => {
          result.current.dispatch({
            type: 'BATCH_UPDATES',
            payload: {
              layers: {
                ...result.current.store.layers,
                [a]: {
                  ...layer,
                  source: undefined,
                  bitmap: new PixelBitmap(SIZE.width, SIZE.height, photo(9).buffer) as unknown as ImageBitmap,
                },
              },
            },
          });
        });
        return { old, current: null, result };
      },
    ],
    [
      'a Curves preview took the slot',
      async () => {
        const { result, a } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        act(() => {
          expect(result.current.layers.tempUpdateLayer({ id: a, toolArgs: curves })).toBe(true);
        });
        return { old, current: null, result };
      },
    ],
    [
      'a record with the same args, installed by someone else, took the slot',
      async () => {
        const { result, a } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        const mine = slotOf(result, a)!;
        act(() => {
          expect(
            result.current.layers.tempUpdateLayer({ id: a, toolArgs: { toolName: 'filter', stack: invertStack } })
          ).toBe(true);
        });
        expect(slotOf(result, a)).not.toBe(mine);
        expect(slotOf(result, a)!.toolArgs).toEqual(mine.toolArgs);
        return { old, current: null, result };
      },
    ],
    [
      'the tool switch discarded the draft',
      async () => {
        const { result } = await mountPhoto();
        preview(result);
        const old = result.current.gallery!.applyStack;
        act(() => discardFilterGalleryDrafts());
        return { old, current: null, result };
      },
    ],
  ];

  describe.each(CASES)('after %s', (_label, build) => {
    it('rejects without a processor call, a history state, or a change to a preview or any pixel', async () => {
      const { old, result } = await build();
      await expectRejected(result, old);
      // Delivered twice, it is still nothing.
      await expectRejected(result, old);
    });

    it('leaves the exact current preview, when there is one, to commit once without a processor call', async () => {
      const { old, current, stack = invertStack, result } = await build();
      if (current === null) return;
      const record = slotOf(result, current)!;
      await expectRejected(result, old);
      expect(slotOf(result, current), 'the current preview was not touched').toBe(record);
      await expectReusedCommit(result, current, result.current.gallery!.applyStack, stack);
    });
  });

  it('two delayed scopes, from two documents, against the exact current preview', async () => {
    // Scope 1: a draft on the first document's layer. Scope 2: a draft on the second document's
    // Background. Current: a draft on a layer of the second document.
    const first = await mountPhoto();
    const { result } = first;
    preview(result);
    const old1 = result.current.gallery!.applyStack;

    await openDocument(result, 7);
    const second = result.current.store.activeLayerId!;
    preview(result);
    const old2 = result.current.gallery!.applyStack;
    const third = await addLayer(result, 8);
    act(() => result.current.layers.setActiveLayer(third));
    expect(slotOf(result, second), 'the second document’s draft was discarded').toBeUndefined();
    preview(result);
    const current = slotOf(result, third)!;

    await expectRejected(result, old1);
    await expectRejected(result, old2);
    await expectRejected(result, old1);
    expect(slotOf(result, third)).toBe(current);

    await expectReusedCommit(result, third, result.current.gallery!.applyStack);
    expect(filterStates(result)).toEqual([[TOOL_ACTION, third]]);
  });

  it('a draft whose preview was refused still applies by computing once, as before', async () => {
    const { result, a } = await mountPhoto();
    const original = bytesOf(result, a);
    // The layer is locked while the preview is attempted: refused, but still this layer's stack.
    act(() => result.current.layers.updateLayer(a, { locked: true }, LOCK_LAYER_ACTION));
    const refused = preview(result);
    expect(codeOf(refused)).toBe('locked');
    expect(slotOf(result, a)).toBeUndefined();
    act(() => result.current.layers.updateLayer(a, { locked: false }, UNLOCK_LAYER_ACTION));
    const before = runs.length;

    expect(await applyWith(result.current.gallery!.applyStack)).toEqual({ ok: true });

    expect(runs.length - before, 'no record to reuse: computed once').toBe(1);
    expect(bytesOf(result, a)).toEqual(inverted(original));
  });
});

describe('the strict writer refuses every token that is not exact', () => {
  /** A preview written through `tempUpdateLayer`, held by the test as the draft would hold it. */
  async function held() {
    const mounted = await mountPhoto({ withGallery: false });
    const { result, a } = mounted;
    const toolArgs = { toolName: 'filter', stack: invertStack } as const satisfies FilterToolArgs;
    act(() => {
      expect(result.current.layers.tempUpdateLayer({ id: a, toolArgs })).toBe(true);
    });
    const record = slotOf(result, a)!;
    const state = result.current.store;
    const token: ExpectedLayerPreview = {
      record,
      layerId: a,
      documentId: state.documentId,
      documentRevision: state.documentRevision,
      branchRevision: state.branchRevision ?? 0,
      historyIndex: state.historyIndex,
    };
    return { ...mounted, record, token, toolArgs };
  }
  async function write(result: Harness, id: string, toolArgs: ToolArgs, expectedPreview: ExpectedLayerPreview) {
    let written!: boolean;
    await act(async () => {
      written = await result.current.layers.updateLayerByTool({ id, toolArgs, expectedPreview });
    });
    return written;
  }

  it('control: the exact token publishes the held record, with no processor call and one state', async () => {
    const { result, a, record, token, toolArgs } = await held();
    const bytes = recordBytes(record);
    const history = actions(result);
    const before = runs.length;

    expect(await write(result, a, toolArgs, token)).toBe(true);

    expect(runs.length).toBe(before);
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    expect(bytesOf(result, a)).toEqual(bytes);
    expect(slotOf(result, a)).toBeUndefined();
  });

  const OTHER_ARGS = { toolName: 'filter', stack: twiceStack } as const satisfies FilterToolArgs;
  const STALE: readonly (readonly [
    string,
    (mounted: Awaited<ReturnType<typeof held>>) => Partial<ExpectedLayerPreview>,
  ])[] = [
    ['another document', () => ({ documentId: 'another-document' })],
    ['another revision of the document', ({ token }) => ({ documentRevision: token.documentRevision + 1 })],
    ['another history branch', ({ token }) => ({ branchRevision: token.branchRevision + 1 })],
    ['an earlier history cursor', ({ token }) => ({ historyIndex: token.historyIndex - 1 })],
    ['a later history cursor', ({ token }) => ({ historyIndex: token.historyIndex + 1 })],
    ['another layer named in the token', ({ background }) => ({ layerId: background })],
    ['a copy of the record, which is not the one in the slot', ({ record }) => ({ record: { ...record } })],
    [
      'a record that was never in the slot',
      ({ record }) => ({ record: { ...record, layer: { ...record.layer }, toolArgs: record.toolArgs } }),
    ],
  ];

  it.each(STALE)(
    'refuses a token for %s: no pixel, preview, history or processor call changes',
    async (_label, change) => {
      const mounted = await held();
      const { result, a, token, toolArgs } = mounted;
      const before = snapshot(result);

      expect(await write(result, a, toolArgs, { ...token, ...change(mounted) })).toBe(false);

      expectUnchanged(result, before);
    }
  );

  it('refuses when the args differ from the record’s', async () => {
    const { result, a, token } = await held();
    const before = snapshot(result);
    expect(await write(result, a, OTHER_ARGS, token)).toBe(false);
    expectUnchanged(result, before);
  });

  it('refuses when the token’s layer is not the layer asked for', async () => {
    const { result, background, token, toolArgs } = await held();
    const before = snapshot(result);
    expect(await write(result, background, toolArgs, token)).toBe(false);
    expectUnchanged(result, before);
  });

  it('refuses when another layer became active, and keeps the preview', async () => {
    const { result, a, background, token, toolArgs } = await held();
    act(() => result.current.layers.setActiveLayer(background));
    const before = snapshot(result);
    expect(await write(result, a, toolArgs, token)).toBe(false);
    expectUnchanged(result, before);
  });

  it('refuses a token delivered through a render that is no longer current, and keeps the preview', async () => {
    const { result, a, background, token, toolArgs } = await held();
    const delayedWriter = result.current.layers.updateLayerByTool;
    act(() => result.current.layers.setActiveLayer(background));
    const before = snapshot(result);

    let written!: boolean;
    await act(async () => {
      written = await delayedWriter({ id: a, toolArgs, expectedPreview: token });
    });

    expect(written).toBe(false);
    expectUnchanged(result, before);
    expect(slotOf(result, a), 'the preview the token named is still in its slot').toBe(token.record);
  });

  it('refuses a record whose layer inputs changed, and keeps the preview', async () => {
    const { result, a, token, toolArgs } = await held();
    const layer = result.current.store.layers[a]!;
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { ...result.current.store.layers, [a]: { ...layer, pos: { ...layer.pos, x: 1 } } } },
      });
    });
    const before = snapshot(result);
    expect(await write(result, a, toolArgs, token)).toBe(false);
    expectUnchanged(result, before);
  });

  it.each([
    ['no raster', { tmpCanvas: null }],
    ['a zero-width raster', { tmpCanvas: { width: 0, height: SIZE.height } }],
    ['a zero-height raster', { tmpCanvas: { width: SIZE.width, height: 0 } }],
  ])('refuses a record with %s', async (_label, lost) => {
    const { result, a, record, token, toolArgs } = await held();
    Object.assign(record.layer, lost);
    const before = snapshot(result);
    expect(await write(result, a, toolArgs, token)).toBe(false);
    expectUnchanged(result, before);
  });

  it('refuses a Curves record under a Filter Gallery token', async () => {
    const mounted = await mountPhoto({ withGallery: false });
    const { result, a } = mounted;
    act(() => {
      expect(result.current.layers.tempUpdateLayer({ id: a, toolArgs: curves })).toBe(true);
    });
    const record = slotOf(result, a)!;
    const state = result.current.store;
    const token: ExpectedLayerPreview = {
      record,
      layerId: a,
      documentId: state.documentId,
      documentRevision: state.documentRevision,
      branchRevision: state.branchRevision ?? 0,
      historyIndex: state.historyIndex,
    };
    const before = snapshot(result);
    expect(await write(result, a, curves, token)).toBe(false);
    expectUnchanged(result, before);
  });
});

describe('the commit does not alias the draft’s raster', () => {
  it('the preview’s raster is not the layer’s: editing one leaves the other', async () => {
    const { result, a } = await mountPhoto();
    const original = bytesOf(result, a);
    preview(result);
    const record = slotOf(result, a)!;
    const previewed = recordBytes(record);
    expect(record.layer.tmpCanvas).not.toBe(rasterOf(result, a));

    (rasterOf(result, a).buffer as Uint8ClampedArray).fill(7);
    expect(recordBytes(record), 'the preview did not change with the layer').toEqual(previewed);
    (record.layer.tmpCanvas as unknown as PixelSource).buffer!.fill(9);
    expect(bytesOf(result, a), 'the layer did not change with the preview').toEqual(new Array(original.length).fill(7));
  });

  it('ownership moves to the layer: the draft cannot reuse the record twice, and a new draft gets a new raster', async () => {
    const { result, a } = await mountPhoto();
    const original = bytesOf(result, a);
    preview(result);
    const first = slotOf(result, a)!;
    const firstRaster = first.layer.tmpCanvas;
    const oldApply = result.current.gallery!.applyStack;
    await applyWith(oldApply);
    expect(slotOf(result, a), 'the slot no longer holds the record').toBeUndefined();

    await expectRejected(result, oldApply);

    // Damage what Apply published; a new draft computes from it, so it cannot be the old record.
    (rasterOf(result, a).buffer as Uint8ClampedArray).fill(7);
    preview(result);
    const second = slotOf(result, a)!;
    expect(second).not.toBe(first);
    expect(second.layer.tmpCanvas).not.toBe(firstRaster);
    expect(recordBytes(second), 'computed from the damaged layer, not from the consumed preview').toEqual(
      inverted(new Array(original.length).fill(7))
    );
    // And its own Apply publishes it, not the damaged layer nor the first record.
    const before = runs.length;
    await applyWith(result.current.gallery!.applyStack);
    expect(runs.length).toBe(before);
    expect(bytesOf(result, a)).toEqual(inverted(new Array(original.length).fill(7)));
  });

  it('an undo after the Apply does not bring the consumed record back', async () => {
    const { result, a } = await mountPhoto();
    const original = bytesOf(result, a);
    preview(result);
    const record = slotOf(result, a)!;
    await applyWith(result.current.gallery!.applyStack);
    await undo(result);

    expect(slotOf(result, a)).toBeUndefined();
    expect(record.layer.tmpCanvas).not.toBe(rasterOf(result, a));
    expect(bytesOf(result, a)).toEqual(original);
  });
});
