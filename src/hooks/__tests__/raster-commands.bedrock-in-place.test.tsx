import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { getSortedLayersArray } from '../../contexts/layer-utils.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import {
  LOCK_LAYER_ACTION,
  NEW_LAYER_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
  TOOL_ACTION,
} from '../../util/constants.ts';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import { useInvertLayer } from '../useInvertLayer.ts';
import { useApplyCurves } from '../useApplyCurves.ts';
import { useFilterGallery } from '../useFilterGallery.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { RasterCommand, RasterCommandResult } from '../raster-command-refusal.ts';

/**
 * Invert, Curves and the Filter Gallery on the background (bedrock) layer, through the real store.
 *
 * The operator decision of 2026-12-11 (`docs/HISTORY-MIGRATION.md`, "Operator rulings") makes these
 * three commands edit the Background in place, as Photoshop does. This file drives the three hooks
 * against `StoreProvider` with the history and durable shadow unmocked, and pins what "in place"
 * means: one `TOOL_ACTION` per apply on the same layer, the layer still the bedrock at the bottom of
 * the stack, the durable shadow current, the document frame untouched, and undo and redo moving
 * between the original and the edited raster. Only the processors are stubbed, because jsdom has no
 * pixels; each run returns a fresh canvas, so the raster a layer shows names the run that made it.
 * The pixels themselves are asserted by `e2e/raster-command-refusals.spec.ts`.
 *
 * It also pins what "in place" must not loosen. The Background lock is not a pixel lock: after an
 * edit the bedrock still refuses a move, a reorder and an opacity change (the refusals live in
 * `useLayer.ts`), and a layer with `locked: true` still refuses all three commands.
 */

// PEWORK-1033: the Filter Gallery checks the GPU before it runs (Invert runs on the GPU only), and jsdom has
// none: the oracle stand-in runner (`oracle-webgl2-runner.ts`) is the GPU here, as in the apply-reuse test.
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  const { oracleWebGL2Runner } = await import('../../__tests__/fixtures/oracle-webgl2-runner.ts');
  return { ...actual, getWebGL2FilterRunner: () => oracleWebGL2Runner(actual) };
});

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: 320, height: 240 };
const lift: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.7],
    [1, 1],
  ],
};
const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    history: useHistory(),
    invert: useInvertLayer(),
    curves: useApplyCurves(),
    gallery: useFilterGallery(),
    selection: useSelectionHistory(),
  };
}
type Harness = { current: ReturnType<typeof useHarness> };

/** Each processor run's output canvas, in run order, so a raster can be traced to the run that made it. */
const produced: OffscreenCanvas[] = [];
let processorSpies: MockInstance[] = [];

/**
 * The commit adopts a processor's canvas as an `ImageBitmap`. The setup stub returns a bare
 * `{ width, height }` for it, so this one records the canvas each bitmap was made from.
 */
type TracedBitmap = { width: number; height: number; close: () => void; from: unknown };
const tracedCreateImageBitmap = async (source: CanvasImageSource): Promise<ImageBitmap> =>
  ({
    width: (source as { width: number }).width,
    height: (source as { height: number }).height,
    close: () => undefined,
    from: source,
  }) satisfies TracedBitmap as unknown as ImageBitmap;

beforeEach(() => {
  produced.length = 0;
  clearCommandStatus();
  vi.stubGlobal('createImageBitmap', vi.fn(tracedCreateImageBitmap));
  processorSpies = (['invert', 'curves', 'filter'] as const).map((name) =>
    vi.spyOn(toolProcessors[name], 'imageProcessor').mockImplementation(() => () => {
      const canvas = new OffscreenCanvas(SIZE.width, SIZE.height);
      produced.push(canvas);
      return [canvas];
    })
  );
});

afterEach(() => {
  for (const spy of processorSpies) spy.mockRestore();
  vi.unstubAllGlobals();
  clearCommandStatus();
});

function mount(): Harness {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  return result;
}

/** The canvas the layer's shown raster was made from: a processor run's output, or the original. */
const rasterOf = (result: Harness, id: string): unknown => {
  const layer = result.current.store.layers[id]!;
  const raster = layer.tmpCanvas ?? layer.bitmap;
  return raster && 'from' in raster ? (raster as unknown as TracedBitmap).from : raster;
};

type Background = Readonly<{
  label: string;
  create: (result: Harness) => Promise<void>;
  /** Asserts the layer shows its original pixels again, given the raster it showed before any edit. */
  expectOriginal: (result: Harness, id: string, original: unknown) => void;
}>;

const NEW_IMAGE: Background = {
  label: 'a New Image background',
  // `File ▸ New`: a blank bedrock, the document's first entry.
  create: async (result) => {
    act(() => {
      result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
    });
  },
  // Undo rebuilds a blank background from its source: the white fill, not any run's output.
  expectOriginal: (result, id) => {
    expect(result.current.store.layers[id]!.source).toMatchObject({ kind: 'blank', color: '#ffffff' });
    expect(produced).not.toContain(rasterOf(result, id));
  },
};

const OPENED_IMAGE: Background = {
  label: 'an opened image background',
  // `File ▸ Open`: the image becomes the bedrock, as `useApp.setImageFromUpload` creates it.
  create: async (result) => {
    const bitmap = new OffscreenCanvas(SIZE.width, SIZE.height);
    await act(async () => {
      await result.current.layers.createLayerFromBitmap(
        { bitmap, name: 'landscape-photo.jpg', size: SIZE, isBedrock: true },
        true
      );
    });
  },
  // Undo shows the opened bitmap itself again.
  expectOriginal: (_result, _id, original) => {
    expect(rasterOf(_result, _id)).toBe(original);
  },
};

const BACKGROUNDS = [NEW_IMAGE, OPENED_IMAGE] as const;
const COMMANDS = ['invert', 'curves', 'filter'] as const;

const APPLY: Record<RasterCommand, (result: Harness) => Promise<RasterCommandResult>> = {
  invert: (result) => result.current.invert.invertActiveLayer(),
  curves: (result) => result.current.curves.applyCurves(lift),
  filter: (result) => result.current.gallery.applyStack(invertStack),
};

async function apply(result: Harness, command: RasterCommand): Promise<RasterCommandResult> {
  if (command === 'filter') {
    // The panel previews as the stack changes, then Apply runs in a later user event. Separate
    // act calls let React commit the draft-version update before Apply uses its current callback.
    act(() => {
      result.current.gallery.previewStack(invertStack);
    });
  }
  let returned!: RasterCommandResult;
  await act(async () => {
    returned = await APPLY[command](result);
  });
  return returned;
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

function bedrockId(result: Harness): string {
  const bedrock = Object.values(result.current.store.layers).filter((layer) => layer.isBedrock);
  expect(bedrock).toHaveLength(1);
  return bedrock[0]!.id;
}

const sortedIds = (result: Harness) => getSortedLayersArray(result.current.store.layers).map((layer) => layer.id);
const actions = (result: Harness) =>
  result.current.store.history.map((entry) => [entry.actionName, entry.layerId] as const);

function expectDurableCurrent(result: Harness) {
  expect(result.current.store.durableStatus).toBe('current');
  expect(result.current.store.durableDiagnostics).toEqual([]);
}

/** The durable shadow's operations, as `[kind, layerId]`. */
const durableOperations = (result: Harness) =>
  (result.current.store.durableDocument?.history ?? []).map((entry) => {
    const operation = entry.operation as { kind: string; layerId?: string };
    return [operation.kind, operation.layerId] as const;
  });

/** A new, empty layer above the background, made the way the Layers panel's New Layer button makes it. */
function addLayerAbove(result: Harness, belowId: string): string {
  const before = new Set(Object.keys(result.current.store.layers));
  const { documentFrame, totalSize } = result.current.store;
  act(() => {
    result.current.layers.createBlankLayer(
      { color: '#ffffff', opacity: 0, pos: { x: documentFrame?.x ?? 0, y: documentFrame?.y ?? 0, ...totalSize } },
      false,
      belowId
    );
  });
  const added = Object.keys(result.current.store.layers).filter((id) => !before.has(id));
  expect(added).toHaveLength(1);
  return added[0]!;
}

/** What an in-place edit of another layer must leave alone: every property and the source it replays from. */
function layerProps(result: Harness, id: string) {
  const { pos, order, opacity, visible, locked, isBedrock, blendMode, source } = result.current.store.layers[id]!;
  // Replay writes the source's optional `isBedrock: false` explicitly; it means the same source.
  const replayable = source && { ...source, isBedrock: Boolean(source.isBedrock) };
  return { pos: { ...pos }, order, opacity, visible, locked, isBedrock, blendMode, source: replayable };
}

/** `layerProps` plus the raster object itself, for the states where no replay has run. */
function layerFacts(result: Harness, id: string) {
  return { ...layerProps(result, id), raster: rasterOf(result, id) };
}

describe.each(BACKGROUNDS)('$label', (background) => {
  it.each(COMMANDS)(
    '%s edits it in place: one history state, still the bedrock, undo and redo round-trip',
    async (command) => {
      const result = mount();
      await background.create(result);
      const id = bedrockId(result);
      const before = result.current.store.layers[id]!;
      const frame = result.current.store.documentFrame;
      const totalSize = { ...result.current.store.totalSize };
      const original = rasterOf(result, id);
      expect(actions(result)).toEqual([[NEW_LAYER_ACTION, id]]);
      expectDurableCurrent(result);

      expect(await apply(result, command)).toEqual({ ok: true });

      const store = result.current.store;
      expect(actions(result)).toEqual([
        [NEW_LAYER_ACTION, id],
        [TOOL_ACTION, id],
      ]);
      expect(store.history[1]!.args).toMatchObject({ toolName: command });
      expect(store.historyIndex).toBe(1);
      expect(Object.keys(store.layers)).toEqual([id]);
      expect(store.activeLayerId).toBe(id);
      // In place: the same layer, still the bedrock, not moved, reordered or reframed.
      expect(store.layers[id]).toMatchObject({ isBedrock: true, order: before.order, pos: before.pos, opacity: 1 });
      expect(store.documentFrame).toEqual(frame);
      expect(store.totalSize).toEqual(totalSize);
      expectDurableCurrent(result);
      expect(durableOperations(result)).toContainEqual(['apply-raster-processor', id]);
      expect(rasterOf(result, id)).toBe(produced.at(-1));

      await undo(result);
      expect(result.current.store.historyIndex).toBe(0);
      expect(Object.keys(result.current.store.layers)).toEqual([id]);
      expect(result.current.store.layers[id]!.isBedrock).toBe(true);
      background.expectOriginal(result, id, original);
      expect(result.current.store.documentFrame).toEqual(frame);
      expectDurableCurrent(result);

      const runsBeforeRedo = produced.length;
      await redo(result);
      expect(result.current.store.historyIndex).toBe(1);
      expect(result.current.store.layers[id]!.isBedrock).toBe(true);
      // Redo replays the stored arguments onto the original source: a new run, shown on the layer.
      expect(produced.length).toBe(runsBeforeRedo + 1);
      expect(rasterOf(result, id)).toBe(produced.at(-1));
      expect(actions(result)).toHaveLength(2);
      expect(result.current.store.documentFrame).toEqual(frame);
      expect(result.current.store.totalSize).toEqual(totalSize);
      expectDurableCurrent(result);
    }
  );

  it.each(COMMANDS)(
    '%s inside a selection edits it in place and records the selection it was limited to',
    async (command) => {
      const result = mount();
      await background.create(result);
      const id = bedrockId(result);
      act(() => {
        result.current.selection.selectAll();
      });
      expect(result.current.store.selections?.length).toBe(1);
      const historyBefore = result.current.store.history.length;

      expect(await apply(result, command)).toEqual({ ok: true });

      const store = result.current.store;
      expect(store.history).toHaveLength(historyBefore + 1);
      const last = store.history.at(-1)!;
      expect(last.actionName).toBe(TOOL_ACTION);
      expect(last.layerId).toBe(id);
      expect(last.args).toMatchObject({ toolName: command });
      // The replayable arguments carry the selection, so redo and a reload clip to it too.
      expect((last.args as { selection?: unknown }).selection).toBeTruthy();
      expect(store.layers[id]!.isBedrock).toBe(true);
      expect(rasterOf(result, id)).toBe(produced.at(-1));
    }
  );

  it('a Filter Gallery preview then Cancel leaves it untouched and adds no history', async () => {
    const result = mount();
    await background.create(result);
    const id = bedrockId(result);
    const original = rasterOf(result, id);

    act(() => {
      expect(result.current.gallery.previewStack(invertStack)).toEqual({ ok: true });
    });
    expect(result.current.store.previewLayers.current[id]?.toolArgs?.toolName).toBe('filter');
    expect(produced).toHaveLength(1);
    act(() => {
      result.current.gallery.cancelPreview();
    });

    expect(result.current.store.previewLayers.current[id]).toBeUndefined();
    expect(actions(result)).toEqual([[NEW_LAYER_ACTION, id]]);
    expect(result.current.store.historyIndex).toBe(0);
    expect(rasterOf(result, id)).toBe(original);
    expect(result.current.store.layers[id]!.isBedrock).toBe(true);
    expectDurableCurrent(result);
  });

  it.each(COMMANDS)('%s edits it in place under another layer, and leaves that layer untouched', async (command) => {
    const result = mount();
    await background.create(result);
    const id = bedrockId(result);
    const top = addLayerAbove(result, id);
    act(() => {
      result.current.layers.setActiveLayer(id);
    });
    const topBefore = layerFacts(result, top);
    const topProps = layerProps(result, top);
    const original = rasterOf(result, id);
    const historyBefore = actions(result);
    expect(sortedIds(result)).toEqual([id, top]);

    expect(await apply(result, command)).toEqual({ ok: true });

    expect(actions(result)).toEqual([...historyBefore, [TOOL_ACTION, id]]);
    expect(sortedIds(result)).toEqual([id, top]);
    expect(result.current.store.layers[id]!.isBedrock).toBe(true);
    expect(rasterOf(result, id)).toBe(produced.at(-1));
    expect(layerFacts(result, top)).toEqual(topBefore);
    expectDurableCurrent(result);

    // Undo and redo replay every layer from its source, so the other layer's raster is a new
    // object; what must hold is that it replays from the same source with the same properties.
    await undo(result);
    background.expectOriginal(result, id, original);
    expect(layerProps(result, top)).toEqual(topProps);
    await redo(result);
    expect(rasterOf(result, id)).toBe(produced.at(-1));
    expect(sortedIds(result)).toEqual([id, top]);
    expect(layerProps(result, top)).toEqual(topProps);
    expectDurableCurrent(result);
  });
});

describe('crop, then a raster command on the background', () => {
  it.each(COMMANDS)(
    '%s keeps the cropped frame through apply, undo and redo, and does not move the background',
    async (command) => {
      const result = mount();
      await OPENED_IMAGE.create(result);
      const id = bedrockId(result);
      const original = rasterOf(result, id);
      const uncropped = result.current.store.documentFrame;

      let cropped = false;
      act(() => {
        cropped = result.current.layers.applyDocumentCrop({ x1: 40, y1: 30, x2: 280, y2: 200 });
      });
      expect(cropped).toBe(true);
      const frame = { x: 40, y: 30, width: 240, height: 170 };
      expect(result.current.store.documentFrame).toEqual(frame);
      const historyBefore = actions(result);
      const pos = { ...result.current.store.layers[id]!.pos };
      expectDurableCurrent(result);

      expect(await apply(result, command)).toEqual({ ok: true });

      expect(actions(result)).toEqual([...historyBefore, [TOOL_ACTION, id]]);
      expect(result.current.store.documentFrame).toEqual(frame);
      expect(result.current.store.totalSize).toEqual({ width: 240, height: 170 });
      expect(result.current.store.layers[id]).toMatchObject({ isBedrock: true, pos });
      expect(rasterOf(result, id)).toBe(produced.at(-1));
      expectDurableCurrent(result);

      await undo(result);
      expect(result.current.store.documentFrame).toEqual(frame);
      expect(rasterOf(result, id)).toBe(original);
      await undo(result);
      expect(result.current.store.documentFrame).toEqual(uncropped);
      await redo(result);
      await redo(result);
      expect(result.current.store.documentFrame).toEqual(frame);
      expect(result.current.store.layers[id]).toMatchObject({ isBedrock: true, pos });
      expect(rasterOf(result, id)).toBe(produced.at(-1));
      expect(actions(result)).toEqual([...historyBefore, [TOOL_ACTION, id]]);
      expectDurableCurrent(result);
    }
  );
});

describe('the Background lock is not a pixel lock', () => {
  it.each(COMMANDS)(
    'after %s, the background still refuses a move, a reorder, an opacity or blend change and a lock',
    async (command) => {
      const result = mount();
      await NEW_IMAGE.create(result);
      const id = bedrockId(result);
      const top = addLayerAbove(result, id);
      act(() => {
        result.current.layers.setActiveLayer(id);
      });
      expect(await apply(result, command)).toEqual({ ok: true });
      const edited = layerFacts(result, id);
      const historyAfterEdit = actions(result);
      expect(edited).toMatchObject({ isBedrock: true, opacity: 1, locked: false });

      act(() => {
        result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' });
      });
      let nudged = true;
      act(() => {
        nudged = result.current.layers.nudgeLayerByKeyboard({ id, deltaX: 1, deltaY: 0, distance: 1 });
      });
      expect(nudged).toBe(false);
      act(() => {
        result.current.layers.moveLayerAfter(id, top);
      });
      for (const arrange of ['bring-to-front', 'bring-forward'] as const) {
        act(() => {
          result.current.layers.arrangeLayer(arrange);
        });
      }
      act(() => {
        result.current.layers.updateLayer(id, { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION);
      });
      act(() => {
        result.current.layers.updateLayer(id, { fillOpacity: 0.5 }, SET_LAYER_FILL_OPACITY_ACTION);
      });
      act(() => {
        result.current.layers.updateLayer(id, { blendMode: 'multiply' }, SET_LAYER_BLEND_MODE_ACTION);
      });
      act(() => {
        result.current.layers.updateLayer(id, { locked: true }, LOCK_LAYER_ACTION);
      });

      expect(layerFacts(result, id)).toEqual(edited);
      expect(result.current.store.layers[id]!.fillOpacity ?? 1).toBe(1);
      expect(sortedIds(result)).toEqual([id, top]);
      expect(actions(result)).toEqual(historyAfterEdit);

      // It stays at the bottom: sending the other layer to the back stops above it.
      act(() => {
        result.current.layers.setActiveLayer(top);
      });
      act(() => {
        result.current.layers.arrangeLayer('send-to-back');
      });
      expect(sortedIds(result)).toEqual([id, top]);

      // The control: the same requests do change an ordinary layer, so the refusals above are real.
      act(() => {
        result.current.layers.updateLayer(top, { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION);
      });
      act(() => {
        result.current.layers.nudgeLayerByKeyboard({ id: top, deltaX: 1, deltaY: 0, distance: 1 });
      });
      expect(result.current.store.layers[top]).toMatchObject({ opacity: 0.5, pos: { x: 1, y: 0 } });
      expect(actions(result)).toEqual([...historyAfterEdit, [SET_LAYER_OPACITY_ACTION, top], [TOOL_ACTION, top]]);
      expect(layerFacts(result, id)).toEqual(edited);
      expectDurableCurrent(result);
    }
  );

  it.each(COMMANDS)('%s still refuses a layer with locked: true, and writes nothing', async (command) => {
    const result = mount();
    await NEW_IMAGE.create(result);
    const id = bedrockId(result);
    const top = addLayerAbove(result, id);
    act(() => {
      result.current.layers.updateLayer(top, { locked: true }, LOCK_LAYER_ACTION);
    });
    act(() => {
      result.current.layers.setActiveLayer(top);
    });
    expect(result.current.store.layers[top]!.locked).toBe(true);
    const historyBefore = actions(result);
    const topBefore = layerFacts(result, top);

    const returned = await apply(result, command);

    expect(returned.ok ? null : returned.refusal.code).toBe('locked');
    expect(actions(result)).toEqual(historyBefore);
    expect(produced).toHaveLength(0);
    expect(layerFacts(result, top)).toEqual(topBefore);
  });
});
