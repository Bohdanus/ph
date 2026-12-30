/**
 * PEWORK-1563: what the user reads, and what is left behind, when Invert or Curves inside a selection is refused or
 * fails. The real store, hooks, processors and footer run; the canvases are the tracked double, so a surface that was
 * made and never given back is counted.
 *
 * Staging is part of the edit now: the frame is measured without a surface, so a canvas or draw failure belongs to the
 * edit and reads "could not be applied". The sentence "could not read this layer's pixels" is kept for a layer whose
 * geometry cannot be staged at all, before anything is attempted. The edit is the only staging: a failure is not
 * followed by a second staging to choose a sentence.
 */
import { act, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import Footer from '../../components/Footer/Footer.tsx';
import { RasterCommandNotice } from '../../components/ToolbarsRight/RasterCommandNotice.tsx';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { LOCK_LAYER_ACTION } from '../../util/constants.ts';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import { useApplyCurves } from '../useApplyCurves.ts';
import { useInvertLayer } from '../useInvertLayer.ts';

/** How the commit was called: how many times, and with the store answering `false` instead of committing. */
const commit = vi.hoisted(() => ({
  calls: 0,
  answer: null as boolean | null,
  holdResult: null as Promise<void> | null,
}));

vi.mock('../../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/useLayer.ts')>();
  return {
    ...actual,
    useLayers: () => {
      const api = actual.useLayers();
      return {
        ...api,
        updateLayerByTool: (params: Parameters<typeof api.updateLayerByTool>[0]) => {
          commit.calls += 1;
          const holdResult = commit.holdResult;
          commit.holdResult = null;
          const result = commit.answer === null ? api.updateLayerByTool(params) : Promise.resolve(commit.answer);
          return holdResult
            ? result.then(async (accepted) => {
                await holdResult;
                return accepted;
              })
            : result;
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
    selection: useSelectionHistory(),
    invert: useInvertLayer(),
    curves: useApplyCurves(),
  };
}
function CurvesHarness() {
  const { applyCurves, status } = useApplyCurves();
  return (
    <>
      <button onClick={() => void applyCurves(lift)}>Apply lift</button>
      <button onClick={() => void applyCurves(IDENTITY_CURVES)}>Apply identity</button>
      <RasterCommandNotice id="curves-status" refusal={status} />
    </>
  );
}
type Harness = { current: ReturnType<typeof useHarness> };
const Providers = ({ children }: { children: ReactNode }) => (
  <StoreProvider>
    <Footer />
    {children}
  </StoreProvider>
);

const pattern = () => {
  const data = new Uint8ClampedArray(LAYER.width * LAYER.height * 4);
  for (let y = 0; y < LAYER.height; y++) {
    for (let x = 0; x < LAYER.width; x++) {
      data.set([20 + x * 17, 30 + y * 23, (x * y * 7 + 13) % 256, 255], (y * LAYER.width + x) * 4);
    }
  }
  return ownedBitmapFrom({ data, width: LAYER.width, height: LAYER.height } as unknown as ImageData);
};

const rotated = { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs;

/** A selected layer; `prepare` puts it in a state whose staging needs a surface of its own, or leaves its bitmap to serve. */
async function build(
  options: { prepare?: ToolArgs; box?: Partial<typeof LAYER>; showCurves?: boolean } = {}
): Promise<Harness> {
  const { result } = renderHook(useHarness, {
    wrapper: options.showCurves
      ? ({ children }) => (
          <Providers>
            <CurvesHarness />
            {children}
          </Providers>
        )
      : Providers,
  });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({
      bitmap: pattern(),
      name: 'subject',
      pos: { ...LAYER, ...options.box },
    });
  });
  if (options.prepare) {
    await act(async () => {
      expect(
        await result.current.layers.updateLayerByTool({
          id: result.current.store.activeLayerId!,
          toolArgs: options.prepare!,
        })
      ).toBe(true);
    });
  }
  const selection = createCommittedRectangleSelection({
    id: 'sel-1',
    rect: { x1: 8, y1: 4, x2: 15, y2: 11 },
    imageSize: DOCUMENT,
    metadata: { featherRadius: 1 },
  })!;
  act(() => result.current.selection.commitSelection(selection, 'create'));
  act(() => result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));
  return result;
}

let made: readonly TrackedCanvas[] = [];

class MaskReadingCanvas extends TrackedCanvas {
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
  commit.calls = 0;
  commit.answer = null;
  commit.holdResult = null;
  made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', MaskReadingCanvas);
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearCommandStatus();
});

const COMMANDS = ['Invert', 'Curves'] as const;
type Command = (typeof COMMANDS)[number];

describe('status after an accepted edit publishes History', () => {
  const holdResult = () => {
    let release!: () => void;
    commit.holdResult = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  };

  it('keeps the newer footer refusal when the first Invert finally returns success', async () => {
    const hook = await build();
    const originalHistory = hook.current.store.history;
    const release = holdResult();
    let first!: Promise<RasterCommandResult>;
    await act(async () => {
      first = hook.current.invert.invertActiveLayer();
    });
    const committed = hook.current.store.history;

    try {
      expect(committed).toHaveLength(originalHistory.length + 1);
      commit.answer = false;
      await act(async () => {
        await expect(hook.current.invert.invertActiveLayer()).resolves.toMatchObject({ ok: false });
      });
      expect(screen.getByTestId('footer-command-status')).toHaveAttribute('data-code', 'commit-refused');
    } finally {
      await act(async () => {
        release();
        await expect(first).resolves.toEqual({ ok: true });
      });
    }
    expect(hook.current.store.history).toBe(committed);
    expect(screen.getByTestId('footer-command-status')).toHaveAttribute('data-code', 'commit-refused');
  });

  it('keeps the newer Curves notice when the first Apply finally returns success', async () => {
    const hook = await build({ showCurves: true });
    const originalHistory = hook.current.store.history;
    const release = holdResult();
    await act(async () => {
      screen.getByRole('button', { name: 'Apply lift' }).click();
    });
    const committed = hook.current.store.history;

    try {
      expect(committed).toHaveLength(originalHistory.length + 1);
      await act(async () => {
        screen.getByRole('button', { name: 'Apply identity' }).click();
      });
      expect(screen.getByRole('status')).toHaveTextContent('Curves has nothing to apply yet.');
    } finally {
      await act(async () => release());
    }
    expect(hook.current.store.history).toBe(committed);
    expect(screen.getByRole('status')).toHaveTextContent('Curves has nothing to apply yet.');
  });
});

/** The sentence the user reads: the footer for Invert, the panel's `status` for Curves. */
const shown = (hook: Harness, command: Command) =>
  command === 'Invert'
    ? screen.getAllByTestId('footer-command-status').at(-1)!.textContent
    : hook.current.curves.status?.message;

/** Runs the command and reports what it answered, and what it left in the document and among the canvases. */
async function attempt(hook: Harness, command: Command) {
  const before = hook.current.store;
  const madeBefore = made.length;
  commit.calls = 0;
  let result!: RasterCommandResult;
  await act(async () => {
    result = await (command === 'Invert'
      ? hook.current.invert.invertActiveLayer()
      : hook.current.curves.applyCurves(lift));
  });
  const after = hook.current.store;
  const surfaces = made.slice(madeBefore);
  return {
    code: result.ok ? 'ok' : result.refusal.code,
    message: result.ok ? '' : result.refusal.message,
    shown: shown(hook, command),
    commitCalls: commit.calls,
    surfacesMade: surfaces.length,
    surfacesKept: surfaces.filter((surface) => !surface.released).length,
    nothingChanged:
      after.layers === before.layers &&
      after.history === before.history &&
      after.historyIndex === before.historyIndex &&
      after.selections === before.selections &&
      after.activeSelectionId === before.activeSelectionId &&
      after.hasUnsavedChanges === false &&
      Object.keys(after.previewLayers.current).length === 0,
  };
}

const canvasFailures: readonly (readonly [string, () => void])[] = [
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
        class extends TrackedCanvas {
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
        class extends TrackedCanvas {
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

describe.each(COMMANDS)('%s inside a selection that is refused or fails', (command) => {
  const applied = `${command} could not be applied to this layer. Nothing was changed.`;
  const unread = `${command} could not read this layer's pixels. Nothing was changed.`;

  it.each(canvasFailures)(
    'says it could not be applied, and stages once, when %s while the edit stages a retained rotation',
    async (_name, fail) => {
      const hook = await build({ prepare: rotated });
      fail();

      const outcome = await attempt(hook, command);

      expect(outcome).toMatchObject({ code: 'commit-refused', message: applied, shown: applied, commitCalls: 1 });
      // The edit's own staging is the only one: it is not repeated to choose the sentence, and it is given back.
      expect(outcome.surfacesMade).toBeLessThanOrEqual(1);
      expect(outcome.surfacesKept).toBe(0);
      expect(outcome.nothingChanged).toBe(true);
    }
  );

  it.each(canvasFailures)(
    'says the same when %s while the edit works on the layer\u2019s own bitmap',
    async (_name, fail) => {
      const hook = await build();
      fail();

      const outcome = await attempt(hook, command);

      expect(outcome).toMatchObject({ code: 'commit-refused', message: applied, shown: applied, commitCalls: 1 });
      expect(outcome.nothingChanged).toBe(true);
    }
  );

  it('allocates nothing to learn why the commit answered false', async () => {
    const hook = await build({ prepare: rotated });
    commit.answer = false;

    const outcome = await attempt(hook, command);

    expect(outcome).toMatchObject({ code: 'commit-refused', message: applied, shown: applied, commitCalls: 1 });
    expect(outcome.surfacesMade).toBe(0);
    expect(outcome.nothingChanged).toBe(true);
  });

  it('says it could not read the layer, before any commit or surface, when its geometry cannot be staged', async () => {
    const hook = await build({ box: { width: Number.NaN } });

    const outcome = await attempt(hook, command);

    expect(outcome).toMatchObject({
      code: 'stage-failed',
      message: unread,
      shown: unread,
      commitCalls: 0,
      surfacesMade: 0,
    });
    expect(outcome.nothingChanged).toBe(true);
  });

  it('refuses a layer over the selection cap with its own sentence, before any commit or surface', async () => {
    const hook = await build({ box: { width: 5000, height: 5000 } });

    const outcome = await attempt(hook, command);

    expect(outcome).toMatchObject({ code: 'selection-over-pixel-limit', commitCalls: 0, surfacesMade: 0 });
    expect(outcome.message).toContain('Deselect to apply it to the whole layer.');
    expect(outcome.shown).toBe(outcome.message);
    expect(outcome.nothingChanged).toBe(true);
  });

  it('refuses a locked layer before any commit or surface', async () => {
    const hook = await build({ prepare: rotated });
    act(() => hook.current.layers.updateLayer(hook.current.store.activeLayerId!, { locked: true }, LOCK_LAYER_ACTION));
    act(() => hook.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));

    const outcome = await attempt(hook, command);

    expect(outcome).toMatchObject({ code: 'locked', commitCalls: 0, surfacesMade: 0 });
    expect(outcome.nothingChanged).toBe(true);
  });
});
