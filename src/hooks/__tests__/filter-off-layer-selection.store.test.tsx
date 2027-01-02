// PEWORK-2307: a filter over a selection that cannot reach the active layer changes no pixel, so it should start no filter
// run and record no History step. The real store, layer writer and filter dialog hook are mounted; the processor is a stub
// that records each run (jsdom has no pixels).
import { act, cleanup, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import type { Selection } from '../../contexts/general-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { forgetFilterDialogParamsForTests, useFilterDialog, type PreviewScheduler } from '../useFilterDialog.ts';

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 64, height: 48 };
/** The active layer covers the document's top left corner only. */
const LAYER = { width: 16, height: 16 };

let frames: (() => void)[] = [];
const scheduler: PreviewScheduler = (run) => {
  frames.push(run);
  return () => {
    frames = frames.filter((pending) => pending !== run);
  };
};

const probe = {} as {
  store: ReturnType<typeof useStore>[0];
  layers: ReturnType<typeof useLayers>;
  selection: ReturnType<typeof useSelectionHistory>;
  dialog: ReturnType<typeof useFilterDialog>;
};

function Dialog() {
  const dialog = useFilterDialog({
    type: 'blur.gaussian',
    onClose: () => undefined,
    schedulePreview: scheduler,
    gpuAvailable: () => true,
    gpuMaxSide: () => 16384,
  });
  useLayoutEffect(() => {
    probe.dialog = dialog;
  });
  return null;
}

function Shell({ open }: { open: boolean }) {
  const [store] = useStore();
  const layers = useLayers();
  const selection = useSelectionHistory();
  useLayoutEffect(() => {
    Object.assign(probe, { store, layers, selection });
  });
  return open ? <Dialog /> : null;
}

let runs = 0;
let processor: MockInstance;

beforeEach(() => {
  runs = 0;
  frames = [];
  forgetFilterDialogParamsForTests();
  processor = vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation(() => () => {
    runs += 1;
    return [new OffscreenCanvas(LAYER.width, LAYER.height)];
  });
});

afterEach(() => {
  cleanup();
  processor.mockRestore();
});

/** A document with a small active layer and a committed rectangle, then the Gaussian Blur dialog. */
function openWithSelection(rect: { x1: number; y1: number; x2: number; y2: number }) {
  const ui = (open: boolean) => (
    <StoreProvider>
      <Shell open={open} />
    </StoreProvider>
  );
  const view = render(ui(false));
  act(() => {
    probe.store.canvasRef.current = document.createElement('canvas');
    probe.store.toolOverlayRef.current = document.createElement('canvas');
    probe.store.previewLayers.current = {};
  });
  act(() => {
    probe.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const background = Object.keys(probe.store.layers)[0];
  act(() => {
    probe.layers.createBlankLayer({ color: '#000000', opacity: 1, pos: { x: 0, y: 0, ...LAYER } }, false, background);
  });
  const layer = Object.keys(probe.store.layers).find((id) => id !== background)!;
  act(() => {
    probe.layers.setActiveLayer(layer);
  });
  const rectangle = createCommittedRectangleSelection({ id: 'selection', rect, imageSize: DOCUMENT })!;
  act(() => {
    probe.selection.commitSelection({ ...rectangle, metadata: { featherRadius: 0 } } as Selection, 'create');
  });
  expect(probe.store.selections).toHaveLength(1);
  act(() => view.rerender(ui(true)));
}

function flushFrame() {
  const pending = frames;
  frames = [];
  act(() => {
    for (const run of pending) run();
  });
}

const ok = () =>
  act(async () => {
    await probe.dialog.ok();
  });

/** Wholly to the right of and below the 16 by 16 layer. */
const OUTSIDE = { x1: 40, y1: 20, x2: 60, y2: 40 };
/** Reaches exactly one pixel of the layer. */
const ONE_PIXEL = { x1: 15, y1: 15, x2: 20, y2: 20 };

describe('a filter whose selection cannot reach the active layer (PEWORK-2307)', () => {
  it('still filters and records one step when the selection reaches one pixel', async () => {
    openWithSelection(ONE_PIXEL);
    const entries = probe.store.history.length;

    flushFrame();
    expect(runs).toBeGreaterThan(0);
    await ok();

    expect(probe.store.history).toHaveLength(entries + 1);
  });

  // Expected to fail: the dialog previews whatever the selection, and the processor filters the whole layer before it
  // finds that no pixel is selected.
  it.fails('starts no filter run for the preview', () => {
    openWithSelection(OUTSIDE);

    flushFrame();

    expect(runs).toBe(0);
  });

  // Expected to fail: OK records a step although no pixel changed.
  it.fails('records no History step on OK', async () => {
    openWithSelection(OUTSIDE);
    const entries = probe.store.history.length;

    flushFrame();
    await ok();

    expect(probe.store.history).toHaveLength(entries);
  });
});
