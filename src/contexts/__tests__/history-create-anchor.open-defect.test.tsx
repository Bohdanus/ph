// PEWORK-1882: New Layer records the layer it was added above (`insertAfterLayerId`). Switching off the History row that
// created that anchor, while a later layer still names it, makes replay throw "Cannot insert a layer after missing
// layer". The toggle is then not applied, and the only report is the durable status, which production shows nowhere.
//
// Ordinary cases pin what is right today: the refused toggle leaves the accepted document untouched, and the toggles
// that need no anchor still apply. The `it.fails` cases pin the gap without choosing the policy: either the toggle
// applies and keeps the later layer, or it is refused without an unhandled replay failure. Drop `.fails` when fixed.
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

type ProbeValue = {
  getState: () => StoreData;
  layers: ReturnType<typeof useLayers>;
  toggle: (historyId: string) => Promise<void>;
  undo: () => Promise<void>;
};

const probeRef = { current: null as ProbeValue | null };

function Probe() {
  const [store] = useStore();
  const layers = useLayers();
  const { toggleDisabled, undo } = useHistory();
  useLayoutEffect(() => {
    probeRef.current = { getState: store.getCurrentState, layers, toggle: toggleDisabled, undo };
  });
  return null;
}

const SIZE = { width: 32, height: 24 };
const state = () => probeRef.current!.getState();
const activeId = () => state().activeLayerId!;

function newLayer(above?: string) {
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

/** The History row that created a layer. */
const rowOf = (layerId: string) => state().history.find((entry) => entry.layerId === layerId)!.id;
const disabled = () =>
  state()
    .history.filter((entry) => entry.disabled)
    .map((entry) => entry.layerId);
const accepted = () => {
  const { history, historyIndex, branchRevision, layers, activeLayerId } = state();
  return { history, historyIndex, branchRevision, layers, activeLayerId };
};

/** The same as values, so that a change made in place would show. */
const shape = () => ({
  rows: state().history.map((entry) => [entry.id, Boolean(entry.disabled)]),
  layers: Object.values(state().layers).map((layer) => [layer.id, layer.name, layer.order]),
});

let base: string;
let a: string;
let b: string;
const errors = vi.fn();
const replayFailures = () => errors.mock.calls.filter(([message]) => message === 'History replay is unavailable');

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

describe('disabling the History row of a layer a later layer was added above', () => {
  it('starts from three layers, the second recorded as added above the first', () => {
    expect(Object.keys(state().layers)).toEqual([base, a, b]);
    expect(state().history.map((entry) => entry.insertAfterLayerId)).toEqual([undefined, base, a]);
  });

  it('leaves the accepted document exactly as it was', async () => {
    const before = accepted();
    const shapeBefore = shape();

    await toggle(rowOf(a));

    const after = accepted();
    expect(after.history).toBe(before.history);
    expect(after.layers).toBe(before.layers);
    expect(after).toEqual(before);
    expect(shape()).toEqual(shapeBefore);
  });

  it('keeps accepting New Layer afterwards', async () => {
    await toggle(rowOf(a));

    const next = newLayer(b);

    expect(Object.keys(state().layers)).toEqual([base, a, b, next]);
  });

  it('still undoes the later layer afterwards, and reports the durable status as current again', async () => {
    await toggle(rowOf(a));

    await act(async () => {
      await probeRef.current!.undo();
    });

    expect(Object.keys(state().layers)).toEqual([base, a]);
    expect(state().durableStatus).toBe('current');
  });

  it('disables the later layer, then the anchor, and brings the anchor back', async () => {
    await toggle(rowOf(b));
    await toggle(rowOf(a));
    expect(disabled()).toEqual([a, b]);
    expect(Object.keys(state().layers)).toEqual([base]);
    expect(replayFailures()).toEqual([]);

    await toggle(rowOf(a));

    expect(Object.keys(state().layers)).toEqual([base, a]);
  });

  it.fails('does not fail a replay to answer the click', async () => {
    await toggle(rowOf(a));

    expect(Object.keys(state().layers)).toContain(b);
    expect(replayFailures()).toEqual([]);
  });

  it.fails('can be asked to bring the later layer back while its anchor stays off', async () => {
    // Off in the order that works, then B alone back on: the same missing anchor, reached from the other side.
    await toggle(rowOf(b));
    await toggle(rowOf(a));
    const bRow = state().history.find((entry) => entry.layerId === b)!.id;

    await toggle(bRow);

    expect(disabled()).toContain(a);
    expect(replayFailures()).toEqual([]);
  });
});
