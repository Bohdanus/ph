/**
 * PEWORK-1563: Invert and Curves with a selection, through the real store, processors and a pixel canvas.
 *
 * The reference is the path both hooks took before `describeProcessorStaging` (parent of 9373015ad): stage the layer,
 * express the selection in the staged frame, commit through `updateLayerByTool`. It is built here from those public
 * functions, not from the hooks under test.
 *
 * "Control" marks a case that also passes on the hooks before 9373015ad.
 */
import { act, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  pixelCanvases,
  PixelOffscreenCanvas,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import Footer from '../../components/Footer/Footer.tsx';
import { stageProcessorInput } from '../../contexts/presentation-evaluator.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { LOCK_LAYER_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { IDENTITY_CURVES, normalizeCurvesAdjustment, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import { useApplyCurves } from '../useApplyCurves.ts';
import { useInvertLayer } from '../useInvertLayer.ts';

/** How many pixel canvases existed when each `updateLayerByTool` call started. */
const commits = vi.hoisted(() => [] as number[]);

vi.mock('../../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/useLayer.ts')>();
  const fixture = await import('../../__tests__/fixtures/pixelCanvas.ts');
  return {
    ...actual,
    useLayers: () => {
      const api = actual.useLayers();
      return {
        ...api,
        updateLayerByTool: (params: Parameters<typeof api.updateLayerByTool>[0]) => {
          commits.push(fixture.pixelCanvases.length);
          return api.updateLayerByTool(params);
        },
      };
    },
  };
});

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
const lift: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.8],
    [1, 1],
  ],
};

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    history: useHistory(),
    selection: useSelectionHistory(),
    invert: useInvertLayer(),
    curves: useApplyCurves(),
  };
}
type Harness = { current: ReturnType<typeof useHarness> };

const Providers = ({ children }: { children: ReactNode }) => (
  <StoreProvider>
    <Footer />
    {children}
  </StoreProvider>
);

/** Every pixel differs from its neighbours, so a frame that is off by one changes the result. */
const pattern = () => {
  const data = new Uint8ClampedArray(LAYER.width * LAYER.height * 4);
  for (let y = 0; y < LAYER.height; y++) {
    for (let x = 0; x < LAYER.width; x++) {
      data.set([20 + x * 17, 30 + y * 23, (x * y * 7 + 13) % 256, 255], (y * LAYER.width + x) * 4);
    }
  }
  return ownedBitmapFrom({ data, width: LAYER.width, height: LAYER.height } as unknown as ImageData);
};

type Variant = Readonly<{
  name: string;
  /** The canvases staging this layer takes: 0 when its own bitmap serves. */
  surfaces: number;
  /** The tool edit that puts the layer into this state, or none. */
  prepare?: ToolArgs;
}>;

const resize = (width: number, height: number) =>
  ({ toolName: 'reposition', resize: { x: LAYER.x, y: LAYER.y, width, height } }) as ToolArgs;

const RETAINED: Variant = {
  name: 'a retained rotation',
  surfaces: 1,
  prepare: { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs,
};
const BORROWED: Variant = { name: 'a layer whose own bitmap serves (control)', surfaces: 0 };
const NEEDS_SURFACE: readonly Variant[] = [
  RETAINED,
  { name: 'a bitmap larger than its box', surfaces: 1, prepare: resize(6, 4) },
  { name: 'a bitmap smaller than its box', surfaces: 1, prepare: resize(18, 12) },
];

type Command = Readonly<{
  name: 'Invert' | 'Curves';
  args: Record<string, unknown>;
  run: (hook: Harness) => Promise<RasterCommandResult>;
}>;

const COMMANDS: readonly Command[] = [
  { name: 'Invert', args: { toolName: 'invert' }, run: (hook) => hook.current.invert.invertActiveLayer() },
  {
    name: 'Curves',
    args: { toolName: 'curves', curves: normalizeCurvesAdjustment(lift) },
    run: (hook) => hook.current.curves.applyCurves(lift),
  },
];

const activeId = (hook: Harness) => hook.current.store.activeLayerId!;

async function build(variant: Variant, { select = true } = {}): Promise<Harness> {
  const { result } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap: pattern(), name: 'subject', pos: { ...LAYER } });
  });
  expect(result.current.store.layers[activeId(result)]!.isBedrock).toBe(false);
  if (variant.prepare) {
    await act(async () => {
      expect(await result.current.layers.updateLayerByTool({ id: activeId(result), toolArgs: variant.prepare! })).toBe(
        true
      );
    });
  }
  if (select) {
    const selection = createCommittedRectangleSelection({
      id: 'sel-1',
      rect: { x1: 8, y1: 4, x2: 15, y2: 11 },
      imageSize: DOCUMENT,
      metadata: { featherRadius: 1 },
    })!;
    act(() => result.current.selection.commitSelection(selection, 'create'));
  }
  act(() => result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));
  return result;
}

/** What the user can see and undo, with ids reduced to whether an entry is about the edited layer. */
function snapshot(hook: Harness) {
  const { layers, history, historyIndex } = hook.current.store;
  const id = activeId(hook);
  const layer = layers[id]!;
  const raster = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  return {
    pos: layer.pos,
    presentationBounds: layer.presentationBounds,
    operations: layer.operations.map((operation) => ({ ...operation, id: '' })),
    pixels: { width: raster.width, height: raster.height, data: Array.from(raster.data) },
    historyIndex,
    history: history.map((entry) => ({
      actionName: entry.actionName,
      onTarget: entry.layerId === id,
      args: entry.actionName === TOOL_ACTION ? entry.args : null,
    })),
  };
}

const matchingPixels = (left: readonly number[], right: readonly number[]) => {
  expect(left).toHaveLength(right.length);
  let same = 0;
  for (let at = 0; at < left.length; at += 4) {
    if (left[at] === right[at] && left[at + 1] === right[at + 1] && left[at + 2] === right[at + 2]) same += 1;
  }
  return same;
};

/** The edit, then Undo, then Redo, as snapshots. */
async function editUndoRedo(hook: Harness, edit: () => Promise<unknown>) {
  const before = snapshot(hook);
  await act(async () => {
    await edit();
  });
  const edited = snapshot(hook);
  await act(async () => {
    await hook.current.history.undo();
  });
  const undone = snapshot(hook);
  await act(async () => {
    await hook.current.history.redo();
  });
  return { before, edited, undone, redone: snapshot(hook) };
}

/** The path before `describeProcessorStaging`. Returns the canvases its staging made. */
async function stagedPath(hook: Harness, command: Command) {
  const { layers, selections } = hook.current.store;
  const layer = layers[activeId(hook)]!;
  const bitmap = (layer.tmpCanvas ?? layer.bitmap)!;
  const before = pixelCanvases.length;
  const staged = stageProcessorInput(layer, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
  const made = pixelCanvases.length - before;
  expect(staged.bitmap === bitmap).toBe(made === 0);
  const toolArgs = { ...command.args, selection: getSelectionProcessorSnapshot(selections[0]!, staged.bounds) };
  const steps = await editUndoRedo(hook, async () =>
    expect(await hook.current.layers.updateLayerByTool({ id: layer.id, toolArgs: toolArgs as ToolArgs })).toBe(true)
  );
  return { made, steps };
}

/** The fixture records path fills without rasterising them; refusing that read makes the mask use its own CPU path. */
class MaskReadingCanvas extends PixelOffscreenCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    const read = this.ctx.getImageData.bind(this.ctx);
    this.ctx.getImageData = (...rect: Parameters<typeof read>) => {
      if (this.ctx.recordedMarks.includes('fill')) throw new Error('paths are not rasterised here');
      return read(...rect);
    };
  }
}

beforeEach(() => {
  clearCommandStatus();
  stubPixelOffscreenCanvas();
  vi.stubGlobal('OffscreenCanvas', MaskReadingCanvas);
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearCommandStatus();
});

describe.each(COMMANDS)('$name inside a selection', (command) => {
  it.each([...NEEDS_SURFACE, BORROWED])(
    'on $name makes no canvas before the edit, and edits, undoes and redoes as the staged path did',
    async (variant) => {
      const reference = await stagedPath(await build(variant), command);
      // The staged path really did take this many canvases, so the zero below is not vacuous.
      expect(reference.made).toBe(variant.surfaces);

      const subject = await build(variant);
      commits.length = 0;
      const invokedAt = pixelCanvases.length;
      const steps = await editUndoRedo(subject, async () => expect(await command.run(subject)).toEqual({ ok: true }));

      // Soft, so that the comparison below is still reported against the hooks that staged first.
      expect.soft(commits).toEqual([invokedAt]);
      expect(steps).toStrictEqual(reference.steps);
      // Part of the layer is selected: some pixels match the whole-layer edit and some do not, so the comparison above
      // can see a selection that is misplaced or ignored.
      const whole = await build(variant, { select: false });
      await act(async () => expect(await command.run(whole)).toEqual({ ok: true }));
      const inside = matchingPixels(steps.edited.pixels.data, snapshot(whole).pixels.data);
      expect(inside).toBeGreaterThan(0);
      expect(inside).toBeLessThan(steps.edited.pixels.data.length / 4);
      expect(steps.undone.pixels).toStrictEqual(steps.before.pixels);
      expect(steps.redone.pixels).toStrictEqual(steps.edited.pixels);
    }
  );
});

describe.each(COMMANDS)('$name, unchanged behaviour (controls)', (command) => {
  it('without a selection makes no canvas before the edit and stores no selection', async () => {
    const hook = await build(RETAINED, { select: false });
    commits.length = 0;
    const invokedAt = pixelCanvases.length;
    await act(async () => expect(await command.run(hook)).toEqual({ ok: true }));

    expect(commits).toEqual([invokedAt]);
    expect(hook.current.store.history.at(-1)!.args).toStrictEqual(command.args);
  });

  it('without an active layer refuses and makes nothing', async () => {
    const hook = await build(RETAINED);
    act(() => hook.current.layers.setActiveLayer(null));
    await expectNoEdit(hook, command, 'no-layer', 0);
  });
});

it('Curves left at identity, with a selection, records nothing and makes nothing (control)', async () => {
  const hook = await build(RETAINED);
  const history = hook.current.store.history;
  commits.length = 0;
  const invokedAt = pixelCanvases.length;
  await act(async () => {
    const result = await hook.current.curves.applyCurves(IDENTITY_CURVES);
    expect(result.ok ? null : result.refusal.code).toBe('nothing-to-apply');
  });

  expect(commits).toEqual([]);
  expect(pixelCanvases.length).toBe(invokedAt);
  expect(hook.current.store.history).toBe(history);
  expect(hook.current.store.hasUnsavedChanges).toBe(false);
});

/** Runs the command and requires that nothing at all was accepted. */
async function expectNoEdit(hook: Harness, command: Command, code: string, commitCalls: number) {
  const { history, historyIndex, layers, previewLayers } = hook.current.store;
  commits.length = 0;
  let returned!: RasterCommandResult;
  await act(async () => {
    returned = await command.run(hook);
  });

  expect(returned.ok ? null : returned.refusal.code).toBe(code);
  expect(commits).toHaveLength(commitCalls);
  expect(hook.current.store.history).toBe(history);
  expect(hook.current.store.historyIndex).toBe(historyIndex);
  expect(hook.current.store.layers).toBe(layers);
  expect(hook.current.store.hasUnsavedChanges).toBe(false);
  expect(previewLayers.current).toEqual({});
  return returned.ok ? '' : returned.refusal.message;
}

/** The sentence the user reads: the footer for Invert, the panel's `status` for Curves. */
const shown = (hook: Harness, command: Command) =>
  command.name === 'Invert'
    ? screen.getAllByTestId('footer-command-status').at(-1)!.textContent
    : hook.current.curves.status?.message;

const CANVAS_FAILURES: readonly (readonly [string, () => void])[] = [
  [
    'no canvas can be made',
    () =>
      vi.stubGlobal(
        'OffscreenCanvas',
        class {
          constructor() {
            throw new Error('canvas budget');
          }
        }
      ),
  ],
  [
    'no 2D context is given',
    () =>
      vi.stubGlobal(
        'OffscreenCanvas',
        class extends PixelOffscreenCanvas {
          override getContext() {
            return null as never;
          }
        }
      ),
  ],
  [
    'the draw fails',
    () =>
      vi.stubGlobal(
        'OffscreenCanvas',
        class extends PixelOffscreenCanvas {
          constructor(width: number, height: number) {
            super(width, height);
            this.ctx.drawImage = () => {
              throw new Error('draw failed');
            };
          }
        }
      ),
  ],
];

describe.each(COMMANDS)('$name refused or failing leaves no edit', (command) => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('on a locked layer (control)', async () => {
    const hook = await build(RETAINED);
    act(() => hook.current.layers.updateLayer(activeId(hook), { locked: true }, LOCK_LAYER_ACTION));
    act(() => hook.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));
    const invokedAt = pixelCanvases.length;

    await expectNoEdit(hook, command, 'locked', 0);
    expect(pixelCanvases.length).toBe(invokedAt);
  });

  it('on a layer over the selection cap (control)', async () => {
    const hook = await build({ name: 'huge', surfaces: 1, prepare: resize(5000, 5000) });
    const invokedAt = pixelCanvases.length;

    await expectNoEdit(hook, command, 'selection-over-pixel-limit', 0);
    expect(pixelCanvases.length).toBe(invokedAt);
  });

  // Staging now happens in the edit, so its failure is the edit's: the message says the edit was not applied.
  it.each(CANVAS_FAILURES)(
    'when staging fails in the edit because %s, and says nothing was applied',
    async (_n, fail) => {
      const hook = await build(RETAINED);
      fail();

      const message = await expectNoEdit(hook, command, 'commit-refused', 1);

      expect(message).toBe(`${command.name} could not be applied to this layer. Nothing was changed.`);
      expect(shown(hook, command)).toBe(message);
    }
  );

  it.each(CANVAS_FAILURES)('when the edit itself fails because %s on a borrowed bitmap (control)', async (_n, fail) => {
    const hook = await build(BORROWED);
    fail();

    const message = await expectNoEdit(hook, command, 'commit-refused', 1);

    expect(message).toBe(`${command.name} could not be applied to this layer. Nothing was changed.`);
    expect(shown(hook, command)).toBe(message);
  });
});
