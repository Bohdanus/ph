import { act, renderHook, waitFor } from '@testing-library/react';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useHistory } from '../../contexts/useHistory.ts';
import { getAssetRegistry } from '../../contexts/asset-registry.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { Selection } from '../../contexts/general-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  canvasSite,
  installFaultCanvas,
  reachableCanvases,
  releaseAttempts,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { useMoveSelectionGesture, useMoveSelectionNudge } from '../useMoveSelectionGesture.ts';

/**
 * Open defect, not fixed, of the Move of selected pixels through its real hook, store and history. The cut, the
 * read-back surface, the copies the look for pixels stages and the copy of a layer that the history replay stages for a
 * Move that ran successfully (a layer carrying a retained operation, or a raster denser than its frame) are all given
 * back; one kind of surface is not:
 *   - the canvas each live preview draws its result into is published in the preview record and is dropped, whole,
 *     when the next pointer move replaces the record or the drag ends: nothing reaches it any more and nothing sets
 *     its sides to zero.
 * The replay's staged copy was the second open defect; the replay step now gives it back once its result is known, and
 * its case below is an ordinary test.
 */

const DOC = { width: 40, height: 30 };
const frame = documentFrameFromSize(DOC);
const LAYER = { x: 5, y: 4, width: 10, height: 8 };

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    history: useHistory(),
    selection: useSelectionHistory(),
    gesture: useMoveSelectionGesture(),
    nudge: useMoveSelectionNudge(),
  };
}

function mount(id: string, staged: boolean) {
  const made = installFaultCanvas({ cpuSelectionMask: true });
  const raster = new TrackedCanvas(LAYER.width, LAYER.height);
  for (let i = 0; i < LAYER.width * LAYER.height; i += 1)
    raster.ctx.pixels.set([(i * 37 + 11) & 255, 90, 200, 255], i * 4);
  const layer = {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: raster,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    pos: { ...LAYER },
    presentationBounds: null,
    operations: staged
      ? [{ id: 'turn', kind: 'affine-transform', enabled: true, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }]
      : [],
  } as unknown as Layer;
  const layers = { raster: layer };
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.store.canvasRef.current = document.createElement('canvas');
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: id,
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
  const selection = createCommittedRectangleSelection({
    id: 's',
    rect: { x1: 7, y1: 5, x2: 12, y2: 9 },
    imageSize: DOC,
  })!;
  act(() =>
    hook.result.current.selection.commitSelection(
      { ...selection, metadata: { featherRadius: 0 } } as Selection,
      'create'
    )
  );
  return { hook, made, setup: new Set<TrackedCanvas>([...made]) };
}

/** The store composes the setup's edit in the background and holds the page while it does. */
const settled = () => waitFor(() => expect(pageView().heavyHeld()).toBe(false));

const fakeEvent = () =>
  ({ pointerId: 1, button: 0, currentTarget: document.createElement('div') }) as unknown as Parameters<
    ReturnType<typeof useMoveSelectionGesture>['start']
  >[0];

/** Surfaces made after the setup, allocated by one of `sites`, still whole, and reached by nothing. */
const leftWhole = (
  made: readonly TrackedCanvas[],
  setup: Set<TrackedCanvas>,
  hook: ReturnType<typeof mount>['hook'],
  sites: readonly string[]
) => {
  const state = hook.result.current.store;
  const reached = reachableCanvases({ state: state.getCurrentState(), previews: state.previewLayers.current });
  return made.filter((canvas) => {
    const attempts = releaseAttempts(canvas);
    return (
      !setup.has(canvas) &&
      !reached.has(canvas) &&
      attempts.width === 0 &&
      attempts.height === 0 &&
      sites.includes(canvasSite(canvas) ?? '')
    );
  });
};

beforeEach(() => {
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the canvas a live preview of the Move draws its result into', () => {
  it('is held by the preview record while the preview is shown', async () => {
    const { hook, made, setup } = mount('left-preview-held', false);
    await settled();
    try {
      act(() => void hook.result.current.gesture.start(fakeEvent(), { x: 8.5, y: 6.5 }));
      act(() => hook.result.current.gesture.move(fakeEvent(), { x: 10.5, y: 6.5 }));
      expect(leftWhole(made, setup, hook, ['placeSelectionLift'])).toEqual([]);
      act(() => hook.result.current.gesture.cancel(fakeEvent()));
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument('left-preview-held');
    }
  });

  it.fails('is given back once per side when the next pointer move replaces it and the drag is cancelled', async () => {
    const { hook, made, setup } = mount('left-preview', false);
    await settled();
    try {
      act(() => void hook.result.current.gesture.start(fakeEvent(), { x: 8.5, y: 6.5 }));
      act(() => hook.result.current.gesture.move(fakeEvent(), { x: 10.5, y: 6.5 }));
      act(() => hook.result.current.gesture.move(fakeEvent(), { x: 11.5, y: 7.5 }));
      act(() => hook.result.current.gesture.cancel(fakeEvent()));
      expect(hook.result.current.store.previewLayers.current).toEqual({});
      expect(leftWhole(made, setup, hook, ['placeSelectionLift'])).toEqual([]);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument('left-preview');
    }
  });
});

describe('the copy of a layer that the history replay stages for a Move that ran successfully', () => {
  it('is not made when the layer needs no staging', async () => {
    const { hook, made, setup } = mount('left-replay-plain', false);
    await settled();
    try {
      await act(async () => hook.result.current.nudge({ x: 1, y: 0 }));
      await act(async () => hook.result.current.history.undo());
      await act(async () => hook.result.current.history.redo());
      expect(leftWhole(made, setup, hook, ['stageProcessorInput', 'renderRasterBacking'])).toEqual([]);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument('left-replay-plain');
    }
  });

  it('is given back once per side when the step has produced its result, on a layer that needs staging', async () => {
    const { hook, made, setup } = mount('left-replay-staged', true);
    await settled();
    try {
      await act(async () => hook.result.current.nudge({ x: 1, y: 0 }));
      expect(hook.result.current.store.history.length).toBeGreaterThan(2);
      await act(async () => hook.result.current.history.undo());
      await act(async () => hook.result.current.history.redo());
      expect(leftWhole(made, setup, hook, ['stageProcessorInput', 'renderRasterBacking'])).toEqual([]);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument('left-replay-staged');
    }
  });
});
