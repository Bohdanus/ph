// PEWORK-1882, the harder shapes of history-create-anchor.open-defect.test.tsx: a chain of three creations, a reorder or
// a deletion between the creation and the click. Each `it.fails` asks only that the later layers stay and that no replay
// fails, which holds whether the toggle is applied or refused. The ordinary cases hold what is right today, among them
// the limit on any fix: an anchor that no row ever created is corrupt data and must keep being refused, not appended.
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayHistory } from '../history-replay.ts';
import { createLayerSource, getSortedLayersArray } from '../layer-utils.ts';
import type { HistoryItem } from '../history-types.ts';
import { NEW_LAYER_ACTION } from '../../util/constants.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

type ProbeValue = {
  getState: () => StoreData;
  layers: ReturnType<typeof useLayers>;
  toggle: (historyId: string) => Promise<void>;
};

const probeRef = { current: null as ProbeValue | null };

function Probe() {
  const [store] = useStore();
  const layers = useLayers();
  const { toggleDisabled } = useHistory();
  useLayoutEffect(() => {
    probeRef.current = { getState: store.getCurrentState, layers, toggle: toggleDisabled };
  });
  return null;
}

const SIZE = { width: 32, height: 24 };
const state = () => probeRef.current!.getState();
const activeId = () => state().activeLayerId!;
/** Bottom to top. */
const stack = () => getSortedLayersArray(state().layers).map((layer) => layer.id);

function newLayer(above: string) {
  act(() => {
    probeRef.current!.layers.createBlankLayer(
      { color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, ...SIZE } },
      false,
      above
    );
  });
  return activeId();
}

async function toggle(historyId: string) {
  await act(async () => {
    await probeRef.current!.toggle(historyId);
  });
}

const createRow = (layerId: string) =>
  state().history.find((entry) => entry.layerId === layerId && entry.actionName === NEW_LAYER_ACTION)!.id;

const errors = vi.fn();
const replayFailures = () => errors.mock.calls.filter(([message]) => message === 'History replay is unavailable');
let base: string;
let a: string;
let b: string;

beforeEach(() => {
  errors.mockReset();
  vi.spyOn(console, 'error').mockImplementation(errors);
  render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  act(() => {
    probeRef.current!.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  base = activeId();
  a = newLayer(base);
  b = newLayer(a);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Switching off the row that created `target` is refused today: nothing about the document changes. */
async function expectUntouched(target: string) {
  const { history, layers, historyIndex } = state();
  await toggle(createRow(target));
  expect(state().history).toBe(history);
  expect(state().layers).toBe(layers);
  expect(state().historyIndex).toBe(historyIndex);
}

/** What any fix has to give: the click fails no replay and loses none of `kept`. */
async function expectAnswered(target: string, kept: readonly string[]) {
  await toggle(createRow(target));
  expect(stack()).toEqual(expect.arrayContaining([...kept]));
  expect(replayFailures()).toEqual([]);
}

describe('a chain of three creations', () => {
  let c: string;

  beforeEach(() => {
    c = newLayer(b);
  });

  it('is stacked in the order it was made', () => {
    expect(stack()).toEqual([base, a, b, c]);
  });

  it('is left untouched by switching off the first creation', async () => {
    await expectUntouched(a);
  });

  it('is left untouched by switching off the middle creation', async () => {
    await expectUntouched(b);
  });

  it.fails('keeps the two later layers when the first creation is switched off', async () => {
    await expectAnswered(a, [base, b, c]);
  });

  it.fails('keeps the last layer when the middle creation is switched off', async () => {
    await expectAnswered(b, [base, a, c]);
  });
});

describe('a later layer moved away from its anchor', () => {
  beforeEach(() => {
    act(() => {
      probeRef.current!.layers.moveLayerAfter(b, base);
    });
  });

  it('is left untouched by switching off the anchor, which its creation row still names', async () => {
    expect(stack()).toEqual([base, b, a]);

    await expectUntouched(a);
  });

  it.fails('keeps the moved layer when the anchor is switched off', async () => {
    await expectAnswered(a, [base, b]);
  });
});

describe('an anchor deleted after the later layer was made', () => {
  beforeEach(() => {
    act(() => {
      probeRef.current!.layers.removeLayer(a);
    });
  });

  it('is left untouched by switching off the deleted layer creation', async () => {
    expect(stack()).toEqual([base, b]);

    await expectUntouched(a);
  });

  it.fails('keeps the later layer when the deleted layer creation is switched off', async () => {
    await expectAnswered(a, [base, b]);
  });
});

describe('an anchor that no row created', () => {
  const orphaned = (): HistoryItem[] => [
    ...state().history.slice(0, 1),
    { ...state().history[2]!, insertAfterLayerId: 'never-created' },
  ];

  it('is refused by replay', () => {
    expect(() =>
      replayHistory(orphaned(), 1, SIZE, {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (layer) => layer,
      })
    ).toThrow(/missing layer "never-created"/);
  });

  it('is reported as an error by the durable conversion', () => {
    const { diagnostics } = legacyHistoryToDurable(orphaned(), { documentId: 'orphaned-anchor' });

    expect(diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([
      expect.objectContaining({ message: expect.stringContaining('never-created') }),
    ]);
  });
});
