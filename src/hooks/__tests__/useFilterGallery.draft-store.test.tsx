import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { MERGE_ACTION, NEW_LAYER_ACTION, REMOVE_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { useFilterGallery } from '../useFilterGallery.ts';
import { discardFilterGalleryDrafts, filterGalleryDraftPreviews } from '../filter-gallery-draft.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import { setFilterBudgetProfile } from '../../filters/filter-admission.ts';
import { filterBudgetDigest } from '../../filters/filter-budget-profile.ts';
import { installFilterBudgetProfile } from '../../filters/filter-budget-startup.ts';
import { FINGERPRINT, RECEIPT, profileFor } from '../../filters/__tests__/filter-budget-fixtures.ts';

/**
 * PEWORK-240 through the real store: a Filter Gallery draft belongs to the layer it was first
 * previewed on, and its cleanups remove only the preview record it installed.
 *
 * `StoreProvider`, `useLayers` and the history run unmocked; only the processors are stubbed,
 * because jsdom has no pixels. Each run returns a fresh canvas, so what a layer shows names the run
 * that made it, and "A shows its own pixels" is "A's raster is the one it had, with no preview".
 * The pixels themselves are asserted by `e2e/filter-gallery-draft.spec.ts`.
 */

// PEWORK-1033: the Filter Gallery checks the GPU before it runs (Invert runs on the GPU only), and jsdom has
// none: the oracle stand-in runner (`oracle-webgl2-runner.ts`) is the GPU here, as in the apply-reuse test.
/** PEWORK-1847: wraps the real writer, so a test can make it reject before or after it publishes. */
const writer = vi.hoisted(() => ({ fail: null as null | ((run: () => Promise<boolean>) => Promise<boolean>) }));

vi.mock('../../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/useLayer.ts')>();
  return {
    ...actual,
    useLayers: () => {
      const layers = actual.useLayers();
      return {
        ...layers,
        updateLayerByTool: (params: Parameters<typeof layers.updateLayerByTool>[0]) =>
          writer.fail ? writer.fail(() => layers.updateLayerByTool(params)) : layers.updateLayerByTool(params),
      };
    },
  };
});

vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  const { oracleWebGL2Runner } = await import('../../__tests__/fixtures/oracle-webgl2-runner.ts');
  return { ...actual, getWebGL2FilterRunner: () => oracleWebGL2Runner(actual) };
});

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: 64, height: 48 };
const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };
const otherStack: FilterStack = {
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

const onDraftDiscarded = vi.fn();

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), gallery: useFilterGallery({ onDraftDiscarded }) };
}
type Harness = { current: ReturnType<typeof useHarness> };

const produced: OffscreenCanvas[] = [];
let processorSpies: MockInstance[] = [];

beforeEach(() => {
  setFilterBudgetProfile(null);
  produced.length = 0;
  onDraftDiscarded.mockClear();
  clearCommandStatus();
  processorSpies = (['filter', 'curves'] as const).map((name) =>
    vi.spyOn(toolProcessors[name], 'imageProcessor').mockImplementation(() => () => {
      const canvas = new OffscreenCanvas(SIZE.width, SIZE.height);
      produced.push(canvas);
      return [canvas];
    })
  );
});

afterEach(() => {
  for (const spy of processorSpies) spy.mockRestore();
  clearCommandStatus();
  setFilterBudgetProfile(null);
});

/** A white New Image with two layers above it, A (black) and then B (red) on top; A is active. */
function mountTwoLayers() {
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  const add = (color: string, belowId: string) => {
    const before = new Set(Object.keys(result.current.store.layers));
    act(() => {
      result.current.layers.createBlankLayer({ color, opacity: 1, pos: { x: 0, y: 0, ...SIZE } }, false, belowId);
    });
    const added = Object.keys(result.current.store.layers).filter((id) => !before.has(id));
    expect(added).toHaveLength(1);
    return added[0]!;
  };
  const background = Object.values(result.current.store.layers)[0]!.id;
  const a = add('#000000', background);
  const b = add('#ff0000', a);
  act(() => {
    result.current.layers.setActiveLayer(a);
  });
  return { result, unmount, a, b };
}

const actions = (result: Harness) =>
  result.current.store.history.map((entry) => [entry.actionName, entry.layerId] as const);
const slot = (result: Harness, id: string) => result.current.store.previewLayers.current[id];
/**
 * What a layer shows when it holds no preview: its own source and properties, and no filter run's
 * output as its raster. (The raster object itself may be promoted from a canvas to a bitmap of the
 * same pixels at any time, so it is not compared by identity.)
 */
const shown = (result: Harness, id: string) => {
  const { bitmap, tmpCanvas, pos, opacity, visible, order, source } = result.current.store.layers[id]!;
  const raster = tmpCanvas ?? bitmap;
  return { source, pos: { ...pos }, opacity, visible, order, filtered: produced.includes(raster as OffscreenCanvas) };
};

function preview(result: Harness, stack = invertStack): RasterCommandResult {
  let previewed!: RasterCommandResult;
  act(() => {
    previewed = result.current.gallery.previewStack(stack);
  });
  return previewed;
}

async function applyWith(apply: (stack: FilterStack) => Promise<RasterCommandResult>, stack = invertStack) {
  let applied!: RasterCommandResult;
  await act(async () => {
    applied = await apply(stack);
  });
  return applied;
}

const codeOf = (result: RasterCommandResult) => (result.ok ? null : result.refusal.code);

describe('the draft belongs to the layer it was first previewed on', () => {
  it('preview on A, select B: A shows its own pixels, nothing is recorded, and Apply waits for a new filter', async () => {
    const { result, a, b } = mountTwoLayers();
    const aBefore = shown(result, a);
    const bBefore = shown(result, b);
    const history = actions(result);

    expect(preview(result)).toEqual({ ok: true });
    expect(slot(result, a)?.toolArgs?.toolName).toBe('filter');
    expect(slot(result, b)).toBeUndefined();

    act(() => {
      result.current.layers.setActiveLayer(b);
    });

    expect(slot(result, a), 'A no longer previews the draft').toBeUndefined();
    expect(shown(result, a)).toEqual(aBefore);
    expect(shown(result, b)).toEqual(bBefore);
    expect(onDraftDiscarded, 'the panel empties its stack').toHaveBeenCalledTimes(1);
    expect(actions(result)).toEqual(history);

    // Apply with the old stack does nothing on B (nor on A).
    expect(codeOf(await applyWith(result.current.gallery.applyStack))).toBe('nothing-to-apply');
    expect(actions(result)).toEqual(history);
    expect(slot(result, b)).toBeUndefined();

    // A filter added again is B's draft, and Apply commits it to B only.
    expect(preview(result)).toEqual({ ok: true });
    expect(await applyWith(result.current.gallery.applyStack)).toEqual({ ok: true });
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, b]]);
    expect(shown(result, a)).toEqual(aBefore);
    expect(result.current.store.history.at(-1)!.args).toMatchObject({ toolName: 'filter', stack: invertStack });
  });

  it('deleting A discards its draft and records only the deletion', () => {
    const { result, a } = mountTwoLayers();
    const history = actions(result);
    preview(result);

    act(() => {
      result.current.layers.removeLayer(a);
    });

    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
    expect(actions(result)).toEqual([...history, [REMOVE_ACTION, a]]);
    expect(Object.keys(result.current.store.previewLayers.current)).toEqual([]);
  });

  it('a New Image replaces the document and discards the draft, recording nothing in either', async () => {
    const { result } = mountTwoLayers();
    const before = result.current.store.documentId;
    preview(result);

    act(() => {
      result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
    });

    expect(result.current.store.documentId).not.toBe(before);
    expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
    expect(actions(result).map(([action]) => action)).toEqual([NEW_LAYER_ACTION]);
    expect(codeOf(await applyWith(result.current.gallery.applyStack))).toBe('nothing-to-apply');
    expect(actions(result).map(([action]) => action)).toEqual([NEW_LAYER_ACTION]);
  });
});

describe('Filter Gallery Apply uses its authorized preview raster', () => {
  it('commits the exact preview without running the processor again and records one history row', async () => {
    const { result, a } = mountTwoLayers();
    const history = actions(result);

    expect(preview(result)).toEqual({ ok: true });
    const entry = slot(result, a)!;
    const previewRaster = entry.layer.tmpCanvas;
    expect(previewRaster).toBeDefined();
    expect(produced).toHaveLength(1);

    expect(await applyWith(result.current.gallery.applyStack)).toEqual({ ok: true });

    expect(produced, 'Apply publishes the preview record instead of recomputing').toHaveLength(1);
    expect(slot(result, a)).toBeUndefined();
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    expect(result.current.store.history.at(-1)?.args).toMatchObject({ toolName: 'filter', stack: invertStack });
    const committed = result.current.store.layers[a]!;
    expect(committed.tmpCanvas ?? committed.bitmap).toMatchObject({
      width: previewRaster!.width,
      height: previewRaster!.height,
    });
  });

  it('recomputes once when this still-owned preview has lost its cached raster', async () => {
    const { result, a } = mountTwoLayers();
    const history = actions(result);

    expect(preview(result)).toEqual({ ok: true });
    const entry = slot(result, a)!;
    expect(produced).toHaveLength(1);
    // Keep the ownership token and args intact while simulating an evicted preview cache.
    Object.assign(entry.layer, { tmpCanvas: null });

    expect(await applyWith(result.current.gallery.applyStack)).toEqual({ ok: true });

    expect(produced, 'an authorized cache miss performs one replacement computation').toHaveLength(2);
    expect(slot(result, a)).toBeUndefined();
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
  });
});

/**
 * Race control. The draft is installed on A, then A's slot is replaced by a NEWER preview, written
 * through `tempUpdateLayer` exactly as Curves or another stack would write it. The old render's
 * Apply and Cancel, the tool switch's discard and the unmount are then delivered: the newer record
 * stays in the slot and the history does not move. The paired control delivers the same cleanups
 * while the draft still owns the slot, and they remove it.
 */
describe('race control through the real store', () => {
  const NEWER: readonly (readonly [string, ToolArgs])[] = [
    ['Curves', { toolName: 'curves', curves: lift } as ToolArgs],
    ['another Filter Gallery stack', { toolName: 'filter', stack: otherStack } as ToolArgs],
  ];

  describe.each(NEWER)('a newer %s preview on A', (_label, newerArgs) => {
    function replaceDraft() {
      const mounted = mountTwoLayers();
      const { result, a } = mounted;
      expect(preview(result)).toEqual({ ok: true });
      const stale = result.current.gallery;
      const installed = slot(result, a);
      let replaced = false;
      act(() => {
        replaced = result.current.layers.tempUpdateLayer({ id: a, toolArgs: newerArgs });
      });
      expect(replaced).toBe(true);
      const newer = slot(result, a);
      expect(newer).toBeDefined();
      expect(newer).not.toBe(installed);
      return { ...mounted, stale, newer, history: actions(result) };
    }

    it('survives the old Apply, which does nothing, and then the old Cancel', async () => {
      const { result, a, stale, newer, history } = replaceDraft();

      const applied = await applyWith(stale.applyStack);
      act(() => stale.cancelPreview());

      expect(applied.ok).toBe(false);
      expect(slot(result, a)).toBe(newer);
      expect(actions(result)).toEqual(history);
    });

    it('survives the old Cancel, and then the old Apply, which does nothing', async () => {
      const { result, a, stale, newer, history } = replaceDraft();

      act(() => stale.cancelPreview());
      const applied = await applyWith(stale.applyStack);

      expect(applied.ok).toBe(false);
      expect(slot(result, a)).toBe(newer);
      expect(actions(result)).toEqual(history);
    });

    it('survives the tool switch’s discard and the unmount', () => {
      const { result, unmount, a, newer, history } = replaceDraft();

      act(() => discardFilterGalleryDrafts());
      expect(slot(result, a)).toBe(newer);
      const previews = result.current.store.previewLayers;
      unmount();

      expect(previews.current[a]).toBe(newer);
      expect(actions(result)).toEqual(history);
    });
  });

  describe('paired control: the draft still owns A’s slot', () => {
    function ownDraft() {
      const mounted = mountTwoLayers();
      expect(preview(mounted.result)).toEqual({ ok: true });
      return { ...mounted, stale: mounted.result.current.gallery, history: actions(mounted.result) };
    }

    it('the old Cancel removes the draft’s preview and records nothing', () => {
      const { result, a, stale, history } = ownDraft();
      act(() => stale.cancelPreview());
      expect(slot(result, a)).toBeUndefined();
      expect(actions(result)).toEqual(history);
    });

    it('the tool switch’s discard removes it', () => {
      const { result, a, history } = ownDraft();
      act(() => discardFilterGalleryDrafts());
      expect(slot(result, a)).toBeUndefined();
      expect(actions(result)).toEqual(history);
    });

    it('the unmount removes it', () => {
      const { result, unmount, a } = ownDraft();
      const previews = result.current.store.previewLayers;
      unmount();
      expect(previews.current[a]).toBeUndefined();
    });

    it('the old Apply commits the draft once, on A', async () => {
      const { result, a, stale, history } = ownDraft();
      expect(await applyWith(stale.applyStack)).toEqual({ ok: true });
      expect(slot(result, a)).toBeUndefined();
      expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    });
  });
});

/**
 * PEWORK-261. New Layer, a layer from a bitmap (Layer via Copy, paste) and Merge flush every pending
 * preview with an unscoped `commitDirtyTool()` before they act, and Layer from Background does the
 * same on a lone Background. A gallery draft is not one of those previews: each command discards it
 * first, removing only the record the draft installed, so the draft's layer keeps its own pixels,
 * no filter state is recorded, and the panel empties its stack. The control is the flush itself: a
 * Curves preview, or a newer preview that replaced the draft's record, is still committed as a
 * state before the command, exactly as before.
 */
describe('layer commands discard the draft instead of committing it', () => {
  type Command = (result: Harness, ids: { a: string; b: string }) => Promise<void>;
  const COMMANDS: readonly (readonly [string, Command, string])[] = [
    [
      'New Layer',
      async (result, { b }) => {
        act(() => {
          result.current.layers.createBlankLayer(
            { color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, ...SIZE } },
            false,
            b
          );
        });
      },
      NEW_LAYER_ACTION,
    ],
    [
      'a layer from a bitmap (Layer via Copy, paste)',
      async (result) => {
        let created: boolean | undefined;
        await act(async () => {
          created = await result.current.layers.createLayerFromBitmap({
            bitmap: new OffscreenCanvas(8, 8) as unknown as ImageBitmap,
            name: 'Layer via Copy',
            pos: { x: 0, y: 0, width: 8, height: 8 },
          });
        });
        expect(created).toBe(true);
      },
      NEW_LAYER_ACTION,
    ],
    [
      'Merge',
      async (result) => {
        let merged: unknown;
        await act(async () => {
          merged = await result.current.layers.mergeAllLayers();
        });
        expect(merged).not.toBeNull();
      },
      MERGE_ACTION,
    ],
  ];

  /** No layer's raster is a filter run's output: the draft was not baked into anything. */
  const nothingFiltered = (result: Harness) =>
    Object.values(result.current.store.layers).every(
      ({ tmpCanvas, bitmap }) => !produced.includes((tmpCanvas ?? bitmap) as OffscreenCanvas)
    );
  const lastAction = (result: Harness) => result.current.store.history.at(-1)!.actionName;

  describe.each(COMMANDS)('%s', (_label, command, commandAction) => {
    it('discards the draft on A: A keeps its own pixels, only the command is recorded, the stack empties', async () => {
      const { result, a, b } = mountTwoLayers();
      const aBefore = shown(result, a);
      const history = actions(result);
      expect(preview(result)).toEqual({ ok: true });
      expect(slot(result, a)?.toolArgs?.toolName).toBe('filter');

      await command(result, { a, b });

      expect(slot(result, a), 'the draft no longer previews on A').toBeUndefined();
      expect(onDraftDiscarded, 'the panel empties its stack').toHaveBeenCalledTimes(1);
      expect(result.current.store.history).toHaveLength(history.length + 1);
      expect(lastAction(result)).toBe(commandAction);
      expect(actions(result).slice(0, history.length)).toEqual(history);
      expect(nothingFiltered(result), 'the draft is baked into no layer').toBe(true);
      if (commandAction !== MERGE_ACTION) expect(shown(result, a)).toEqual(aBefore);
      // The draft is gone, so the old stack has nothing to apply.
      expect(codeOf(await applyWith(result.current.gallery.applyStack))).toBe('nothing-to-apply');
      expect(result.current.store.history).toHaveLength(history.length + 1);
    });

    it('control: still commits a Curves preview on A as a state before the command', async () => {
      const { result, a, b } = mountTwoLayers();
      const history = actions(result);
      act(() => {
        expect(
          result.current.layers.tempUpdateLayer({ id: a, toolArgs: { toolName: 'curves', curves: lift } as ToolArgs })
        ).toBe(true);
      });

      await command(result, { a, b });

      expect(onDraftDiscarded).not.toHaveBeenCalled();
      expect(actions(result).slice(0, history.length + 1)).toEqual([...history, [TOOL_ACTION, a]]);
      expect(result.current.store.history[history.length]!.args).toMatchObject({ toolName: 'curves' });
      expect(result.current.store.history).toHaveLength(history.length + 2);
      expect(lastAction(result)).toBe(commandAction);
    });

    it('race control: a newer preview that replaced the draft’s record is committed, not discarded', async () => {
      const { result, a, b } = mountTwoLayers();
      expect(preview(result)).toEqual({ ok: true });
      const history = actions(result);
      act(() => {
        expect(
          result.current.layers.tempUpdateLayer({ id: a, toolArgs: { toolName: 'curves', curves: lift } as ToolArgs })
        ).toBe(true);
      });

      await command(result, { a, b });

      expect(actions(result).slice(0, history.length + 1)).toEqual([...history, [TOOL_ACTION, a]]);
      expect(result.current.store.history[history.length]!.args).toMatchObject({ toolName: 'curves' });
      expect(lastAction(result)).toBe(commandAction);
    });
  });

  describe('Layer from Background', () => {
    /** A white New Image whose only layer is its Background, active. */
    function mountBackground() {
      const { result } = renderHook(useHarness, { wrapper: StoreProvider });
      act(() => {
        result.current.store.canvasRef.current = document.createElement('canvas');
        result.current.store.toolOverlayRef.current = document.createElement('canvas');
        result.current.store.previewLayers.current = {};
      });
      act(() => {
        result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
      });
      const background = Object.values(result.current.store.layers)[0]!.id;
      act(() => {
        result.current.layers.setActiveLayer(background);
      });
      return { result, background };
    }

    async function convert(result: Harness) {
      let converted: unknown;
      await act(async () => {
        converted = await result.current.layers.convertBedrockLayer();
      });
      expect(converted).not.toBeNull();
    }

    it('discards the Background’s draft: only the conversion is recorded, and the stack empties', async () => {
      const { result, background } = mountBackground();
      const history = actions(result);
      expect(preview(result)).toEqual({ ok: true });
      expect(slot(result, background)?.toolArgs?.toolName).toBe('filter');

      await convert(result);

      expect(slot(result, background)).toBeUndefined();
      expect(result.current.store.layers[background]!.isBedrock).toBe(false);
      expect(onDraftDiscarded).toHaveBeenCalledTimes(1);
      expect(actions(result)).toEqual([...history, [NEW_LAYER_ACTION, background]]);
      expect(nothingFiltered(result), 'the converted layer holds the Background’s own pixels').toBe(true);
    });

    it('control: still commits a Curves preview on the Background before the conversion', async () => {
      const { result, background } = mountBackground();
      const history = actions(result);
      act(() => {
        expect(
          result.current.layers.tempUpdateLayer({
            id: background,
            toolArgs: { toolName: 'curves', curves: lift } as ToolArgs,
          })
        ).toBe(true);
      });

      await convert(result);

      expect(onDraftDiscarded).not.toHaveBeenCalled();
      expect(actions(result)).toEqual([...history, [TOOL_ACTION, background], [NEW_LAYER_ACTION, background]]);
    });
  });
});

// A writer that rejects reports nothing itself; only the History says whether the edit was taken.
describe('an Apply whose writer rejects', () => {
  const applyRejected = async (result: Harness) => {
    let thrown: unknown;
    await act(async () => {
      try {
        await result.current.gallery.applyStack(invertStack);
      } catch (error) {
        thrown = error;
      }
    });
    writer.fail = null;
    expect(thrown).toEqual(new Error('writer lost'));
  };

  it('keeps the draft and says so when nothing was recorded, and applies once on retry', async () => {
    const { result, a } = mountTwoLayers();
    const history = actions(result);
    expect(preview(result)).toEqual({ ok: true });
    writer.fail = () => Promise.reject(new Error('writer lost'));

    await applyRejected(result);

    expect(actions(result)).toEqual(history);
    expect(result.current.gallery.status?.code).toBe('commit-refused');
    expect(await applyWith(result.current.gallery.applyStack)).toEqual({ ok: true });
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
  });

  it('removes the preview a recomputing writer had staged before it rejected', async () => {
    const { result, a } = mountTwoLayers();
    const history = actions(result);
    expect(preview(result)).toEqual({ ok: true });
    // Evicted cache: this Apply recomputes, and the writer stages that result before publishing.
    Object.assign(slot(result, a)!.layer, { tmpCanvas: null });
    const stage = result.current.layers.tempUpdateLayer;
    writer.fail = () => {
      stage({ id: a, toolArgs: { toolName: 'filter', stack: invertStack } as ToolArgs });
      expect(slot(result, a)).toBeDefined();
      return Promise.reject(new Error('writer lost'));
    };

    await applyRejected(result);

    expect(slot(result, a), 'nothing is left for a later flush to record').toBeUndefined();
    expect(actions(result)).toEqual(history);
    expect(await applyWith(result.current.gallery.applyStack)).toEqual({ ok: true });
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
  });

  it('retires the draft without claiming a refusal when the edit was recorded first', async () => {
    const { result, a } = mountTwoLayers();
    const history = actions(result);
    expect(preview(result)).toEqual({ ok: true });
    writer.fail = async (run) => {
      await run();
      throw new Error('writer lost');
    };

    await applyRejected(result);

    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    expect(result.current.gallery.status).toBeNull();
    expect(onDraftDiscarded, 'the panel empties its stack').toHaveBeenCalledTimes(1);
    expect((await applyWith(result.current.gallery.applyStack)).ok).toBe(false);
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
  });
});

/**
 * PEWORK-262. Export (File > Save, Ctrl+S and the two mobile entry points) and the autosave snapshot
 * run an unscoped `commitDirtyTool()` without discarding first. That flush leaves the exact record
 * an open gallery's draft installed out of the layers it returns and out of history, and keeps it
 * previewing in its slot, so the draft can still be applied or cancelled. Any other preview,
 * including a newer one that replaced the draft's record, is flushed exactly as before.
 */
describe('export and autosave leave the draft out and keep it previewing', () => {
  /** Whether a returned layer record's raster is a filter (or Curves) run's output. */
  const filtered = (layers: Record<string, { tmpCanvas?: unknown; bitmap?: unknown }> | null, id: string) => {
    const layer = layers?.[id];
    if (!layer) throw new Error(`no layer ${id} in the returned layers`);
    return produced.includes((layer.tmpCanvas ?? layer.bitmap) as OffscreenCanvas);
  };
  const curves = { toolName: 'curves', curves: lift } as ToolArgs;
  const flush = (result: Harness) => {
    let returned!: ReturnType<Harness['current']['layers']['commitDirtyTool']>;
    act(() => {
      returned = result.current.layers.commitDirtyTool();
    });
    return returned;
  };
  const autosave = (result: Harness) => {
    let returned!: ReturnType<Harness['current']['layers']['getLayersForAutosave']>;
    act(() => {
      returned = result.current.layers.getLayersForAutosave();
    });
    return returned;
  };

  it('the export flush returns A’s own pixels, records nothing, and keeps the draft’s exact record', async () => {
    const { result, a } = mountTwoLayers();
    const aBefore = shown(result, a);
    const history = actions(result);
    expect(preview(result)).toEqual({ ok: true });
    const installed = slot(result, a);
    expect([...filterGalleryDraftPreviews()], 'the registry names the draft’s record').toEqual([installed]);

    const returned = flush(result);

    expect(returned).not.toBeNull();
    expect(filtered(returned, a), 'the exported A is not the draft').toBe(false);
    expect(actions(result)).toEqual(history);
    expect(slot(result, a), 'the draft keeps previewing').toBe(installed);
    expect(shown(result, a)).toEqual(aBefore);
    expect(onDraftDiscarded).not.toHaveBeenCalled();

    // Still a live draft: Apply commits it once, on A.
    expect(await applyWith(result.current.gallery.applyStack)).toEqual({ ok: true });
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    expect(result.current.store.history.at(-1)!.args).toMatchObject({ toolName: 'filter', stack: invertStack });
  });

  it('control: the same flush still commits a Curves preview on B, beside the kept draft on A', () => {
    const { result, a, b } = mountTwoLayers();
    const history = actions(result);
    expect(preview(result)).toEqual({ ok: true });
    const installed = slot(result, a);
    act(() => {
      expect(result.current.layers.tempUpdateLayer({ id: b, toolArgs: curves })).toBe(true);
    });

    const returned = flush(result);

    expect(actions(result)).toEqual([...history, [TOOL_ACTION, b]]);
    expect(result.current.store.history.at(-1)!.args).toMatchObject({ toolName: 'curves' });
    expect(filtered(returned, b), 'B is exported with its Curves').toBe(true);
    expect(filtered(returned, a)).toBe(false);
    expect(slot(result, b)).toBeUndefined();
    expect(slot(result, a), 'the draft keeps previewing').toBe(installed);
  });

  it.each([
    ['Curves', curves],
    ['another Filter Gallery stack', { toolName: 'filter', stack: otherStack } as ToolArgs],
  ] as const)(
    'race control: a newer %s record that replaced the draft’s is committed by the flush',
    (_label, newer) => {
      const { result, a } = mountTwoLayers();
      expect(preview(result)).toEqual({ ok: true });
      const history = actions(result);
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: a, toolArgs: newer })).toBe(true);
      });
      expect([...filterGalleryDraftPreviews()], 'the draft no longer owns A’s slot').toEqual([]);

      const returned = flush(result);

      expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
      expect(result.current.store.history.at(-1)!.args).toMatchObject({ toolName: newer.toolName });
      expect(filtered(returned, a)).toBe(true);
      expect(slot(result, a)).toBeUndefined();
    }
  );

  it('the autosave snapshot leaves the draft out and does not discard it', () => {
    const { result, a } = mountTwoLayers();
    const history = actions(result);
    expect(preview(result)).toEqual({ ok: true });
    const installed = slot(result, a);

    const snapshot = autosave(result);

    expect(snapshot).not.toBeNull();
    expect(filtered(snapshot, a), 'the snapshot holds A’s own pixels').toBe(false);
    expect(slot(result, a), 'the draft keeps previewing').toBe(installed);
    expect(actions(result)).toEqual(history);
    expect(onDraftDiscarded).not.toHaveBeenCalled();
  });

  it('control: the autosave snapshot still includes a Curves preview, and keeps it', () => {
    const { result, a } = mountTwoLayers();
    const history = actions(result);
    act(() => {
      expect(result.current.layers.tempUpdateLayer({ id: a, toolArgs: curves })).toBe(true);
    });
    const installed = slot(result, a);

    const snapshot = autosave(result);

    expect(filtered(snapshot, a), 'the snapshot holds the Curves preview').toBe(true);
    expect(slot(result, a)).toBe(installed);
    expect(actions(result)).toEqual(history);
  });
});

/** Installs the fixture profile (qualified, generous for these sizes) through the one injection point. */
function installFixtureProfile() {
  const profile = profileFor([RECEIPT]);
  const installed = installFilterBudgetProfile({
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts: [RECEIPT],
    observedFingerprint: FINGERPRINT,
  });
  if (!installed.installed) throw new Error(`${installed.kind}: ${installed.detail}`);
}

const twoFilterStack: FilterStack = {
  version: 1,
  filters: [
    { id: 'f1', type: 'adjustment.invert', enabled: true },
    { id: 'f2', type: 'adjustment.invert', enabled: true },
  ],
};

describe('valid input is unchanged by admission (regression, PEWORK-1033 review)', () => {
  it.each([
    ['no profile installed', false],
    ['a qualified profile that fits', true],
  ] as const)(
    'a two-filter stack under %s: previews once, Apply publishes that preview as one history row',
    async (_name, withProfile) => {
      if (withProfile) installFixtureProfile();
      const { result, a } = mountTwoLayers();
      const history = actions(result);

      expect(preview(result, twoFilterStack)).toEqual({ ok: true });
      expect(slot(result, a)).toBeDefined();
      expect(produced).toHaveLength(1);
      expect(actions(result), 'a preview records nothing').toEqual(history);

      expect(await applyWith(result.current.gallery.applyStack, twoFilterStack)).toEqual({ ok: true });
      expect(produced, 'Apply publishes the preview instead of running again').toHaveLength(1);
      expect(slot(result, a)).toBeUndefined();
      expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
      expect(result.current.store.history.at(-1)?.args).toMatchObject({ toolName: 'filter', stack: twoFilterStack });
    }
  );

  it('a recomputing Apply of a two-filter stack under a qualified profile also records exactly one row', async () => {
    installFixtureProfile();
    const { result, a } = mountTwoLayers();
    const history = actions(result);
    expect(preview(result, twoFilterStack)).toEqual({ ok: true });
    Object.assign(slot(result, a)!.layer, { tmpCanvas: null });

    expect(await applyWith(result.current.gallery.applyStack, twoFilterStack)).toEqual({ ok: true });
    expect(produced, 'the lost preview raster is computed once more').toHaveLength(2);
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
  });
});
