// PEWORK-1854: Brightness/Contrast is stored in History under the tool name `levels`, with `brightness` and
// `contrast`. A later Levels adjustment with other parameters must not reinterpret, or silently drop, entries already
// written this way, so the serialized row below is kept literally. jsdom does not filter pixels: what is pinned is the
// retained operation and the CSS filter it is drawn with; e2e/levels.spec.ts holds the pixels through Undo and Redo.
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData, type StoreDispatch } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayHistory, type HistoryReplayDependencies } from '../history-replay.ts';
import { createLayerSource } from '../layer-utils.ts';
import { getPresentationFilter, retainedPresentationOperations } from '../presentation-evaluator.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const STORED_ROW =
  '{"id":"levels-1","actionName":"tool","layerId":"layer-1","args":{"toolName":"levels","brightness":30,"contrast":-20}}';
// Sliders are proportionate: brightness 30 of 150 is 1 + 0.2, contrast -20 of 100 is 1 - 0.2.
const STORED_FILTER = 'brightness(120%) contrast(80%)';

const SIZE = { width: 100, height: 80 };
const FRAME = { x: 0, y: 0, ...SIZE };

function layer(): Layer {
  return {
    id: 'layer-1',
    name: 'Layer 1',
    isBedrock: true,
    bitmap: null,
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    pos: FRAME,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, size: SIZE, isBedrock: true },
  };
}

const stored = () => JSON.parse(STORED_ROW) as HistoryItem;
const opening = () =>
  ({
    id: 'open',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId: 'layer-1',
    documentSource: { layers: { 'layer-1': layer() }, size: SIZE, frame: FRAME },
  }) as HistoryItem;

const dependencies: HistoryReplayDependencies = {
  createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
    createLayerSource({ layerId, layers, source, insertAfterLayerId }),
  applyRasterTool: () => {
    throw new Error('a stored Brightness/Contrast row is a retained filter, not a raster edit');
  },
};

/** The filter the renderer draws a layer with. */
const filterOf = (of: Layer) => getPresentationFilter(retainedPresentationOperations(of));

beforeAll(() => overrideCanvasFilterSupport(true));
afterAll(() => overrideCanvasFilterSupport(null));

describe('a stored Brightness/Contrast History row', () => {
  it('replays as one enabled filter holding the stored values', () => {
    const { layers } = replayHistory([opening(), stored()], 1, SIZE, dependencies, FRAME);
    const replayed = layers['layer-1']!;

    expect(replayed.operations).toEqual([{ id: 'levels-1', args: stored().args, enabled: true }]);
    expect(filterOf(replayed)).toBe(STORED_FILTER);
  });

  it('adds nothing while the row is disabled', () => {
    const { layers } = replayHistory([opening(), { ...stored(), disabled: true }], 1, SIZE, dependencies, FRAME);

    expect(layers['layer-1']!.operations).toEqual([]);
  });

  it('converts to the durable model with the same stored values', () => {
    const converted = legacyHistoryToDurable([opening(), stored()], { documentId: 'stored-levels' });
    const replayed = replayDurableDocument(converted.document, converted.legacyCursorToDurableCursor[1]!);

    expect(converted.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(replayed.layers['layer-1']!.operations).toMatchObject([
      { kind: 'apply-filter', filter: { toolName: 'levels', args: { brightness: 30, contrast: -20 } } },
    ]);
  });

  it('is applied, undone and redone by the mounted store without being rewritten', async () => {
    let probe!: {
      state: () => StoreData;
      dispatch: StoreDispatch;
      reset: (index: number) => Promise<void>;
      undo: () => Promise<void>;
      redo: () => Promise<void>;
    };
    function Probe() {
      const [store, dispatch] = useStore();
      const { resetHistoryTo, undo, redo } = useHistory();
      useLayoutEffect(() => {
        probe = { state: store.getCurrentState, dispatch, reset: resetHistoryTo, undo, redo };
      });
      return null;
    }
    render(
      <StoreProvider>
        <Probe />
      </StoreProvider>
    );
    act(() => {
      probe.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'stored-levels',
          history: [opening(), stored()],
          historyIndex: 0,
          updates: { layers: { 'layer-1': layer() }, totalSize: SIZE, documentFrame: FRAME },
        },
      });
    });
    const drawnWith = () => filterOf(probe.state().layers['layer-1']!);
    const run = async (step: () => Promise<void>) => {
      await act(async () => {
        await step();
      });
    };

    await run(() => probe.reset(1));
    expect(drawnWith()).toBe(STORED_FILTER);
    await run(() => probe.undo());
    expect(drawnWith()).toBe('none');
    await run(() => probe.redo());
    expect(drawnWith()).toBe(STORED_FILTER);
    expect(JSON.stringify(probe.state().history[1])).toBe(STORED_ROW);
  });
});
