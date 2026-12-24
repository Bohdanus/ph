/**
 * PEWORK-302 (H-I5): the real store, the real `useHistory` and the real `AutoSaveProvider` together, with a
 * History navigation parked at its publish step.
 *
 * `architecture-autosave-revision.test.tsx` drives the provider with a mocked store and a flag standing for
 * "a navigation is still being painted". This file shows that the flag is what the real provider reports: while
 * `useHistory` has moved the cursor but has not yet had its pixels accepted, the store says the replay
 * presentation is pending, autosave encodes and writes nothing, and the end of the navigation (accepted or refused)
 * changes only a ref, so autosave must wake itself.
 *
 * What is real: `StoreProvider`, `useHistory`, `AutoSaveProvider`. What is replaced: storage (an in-memory slot),
 * the PSD encoder (writes the history index into the buffer), `getLayersForAutosave`, the tool, app and unsaved
 * changes contexts, and `drawLayersToCanvas` (accept or refuse). The navigation is parked by wrapping the store's
 * own `publishDurableNavigationPresentation` with an explicit gate, as `architecture-history-overlap.test.tsx` does.
 *
 * NOT COVERED: real pixels, a real IndexedDB transaction and a reload (browser acceptance, PEWORK-286).
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider } from '../AutoSaveContext.tsx';
import * as renderer from '../layer-renderer.ts';
import * as storeModule from '../StoreContext.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import type { AutosaveRecord } from '../autosave-storage.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';

const { slot, writes, latestState, saveAutosaveMock } = vi.hoisted(() => {
  const slotBox: { record: unknown } = { record: null };
  const writeLog: number[] = [];
  return {
    slot: slotBox,
    writes: writeLog,
    latestState: { current: null as null | { historyIndex: number } },
    saveAutosaveMock: vi.fn(async (record: { metadata: { historyIndex: number } }) => {
      slotBox.record = record;
      writeLog.push(record.metadata.historyIndex);
    }),
  };
});

vi.mock('../psd-utils.ts', () => ({
  savePsd: async (layers: { index: number }) => new Uint8Array([layers.index]).buffer,
  loadPsd: vi.fn(),
}));
vi.mock('../autosave-storage.ts', () => ({
  loadAutosave: async () => slot.record,
  saveAutosave: saveAutosaveMock,
  clearAutosave: async () => {
    slot.record = null;
  },
  isAutosaveAvailable: () => true,
}));
vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({
    commitDirtyTool: vi.fn(),
    // The encoder is handed whatever the store shows when the snapshot is taken.
    getLayersForAutosave: () => ({ index: latestState.current?.historyIndex ?? -1 }),
  }),
}));
vi.mock('../UnsavedChangesContext.tsx', () => ({
  useUnsavedChanges: () => ({ confirmDiscard: vi.fn().mockResolvedValue(true), isDocumentDirty: () => false }),
}));
vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: { toolName: 'reposition' },
    getToolArgsForCommit: () => ({ toolName: 'reposition' }),
  }),
}));
vi.mock('../../hooks/useApp.ts', () => ({
  useApp: () => ({ setImageFromUpload: vi.fn().mockResolvedValue(true) }),
  documentImportRevision: () => 0,
}));
vi.mock('../../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx', () => ({ default: () => null }));

const size = { width: 8, height: 8 };
const frame = { x: 0, y: 0, ...size };
const baseLayer = (): Layer => ({
  id: 'L',
  name: 'L',
  isBedrock: true,
  bitmap: null,
  tmpCanvas: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 1,
  pos: frame,
  presentationBounds: null,
  operations: [],
  source: { kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true },
});

function loadDocument(api: { dispatch: (action: never) => void }) {
  const layer = baseLayer();
  const history: HistoryItem[] = [
    {
      id: 'O',
      layerId: 'L',
      actionName: OPEN_DOCUMENT_ACTION,
      documentSource: { layers: { L: layer }, size, frame },
    },
  ];
  for (let i = 1; i <= 3; i++) {
    history.push({
      id: `R${i}`,
      layerId: 'L',
      actionName: SET_LAYER_OPACITY_ACTION,
      args: { opacity: 1 - i / 10 },
    });
  }
  act(() =>
    api.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'D',
        history,
        historyIndex: 3,
        updates: {
          layers: { L: { ...layer, opacity: 0.7 } },
          totalSize: size,
          documentFrame: frame,
          activeLayerId: 'L',
          hasImage: true,
        },
      },
    } as never)
  );
}

interface Held {
  release: () => void;
}
/** Parks the first navigation after `skip` unheld ones at its publish step; the provider's own publish runs when it is released. */
function holdNextPublish(skip = 0): Held[] {
  const held: Held[] = [];
  let remaining = 1;
  let unheld = skip;
  const real = storeModule.useStore;
  vi.spyOn(storeModule, 'useStore').mockImplementation(() => {
    const [state, dispatch] = real();
    return [
      {
        ...state,
        publishDurableNavigationPresentation: (attemptId?: number) => {
          if (unheld > 0) {
            unheld -= 1;
            return state.publishDurableNavigationPresentation(attemptId);
          }
          if (remaining <= 0) return state.publishDurableNavigationPresentation(attemptId);
          remaining -= 1;
          return new Promise((resolve) => {
            held.push({ release: () => resolve(state.publishDurableNavigationPresentation(attemptId)) });
          });
        },
      },
      dispatch,
    ] as ReturnType<typeof useStore>;
  });
  return held;
}
/** The rollback of a refused paint cannot be dispatched: its second APPLY_HISTORY_REPLAY throws, as a throwing reducer would. */
function throwOnRollback() {
  let replays = 0;
  const real = storeModule.useStore;
  vi.spyOn(storeModule, 'useStore').mockImplementation(() => {
    const [state, dispatch] = real();
    return [
      state,
      (action: Parameters<typeof dispatch>[0]) => {
        if (action.type === 'APPLY_HISTORY_REPLAY') {
          replays += 1;
          if (replays > 1) throw new Error('rollback dispatch failed');
        }
        return dispatch(action);
      },
    ] as ReturnType<typeof useStore>;
  });
}
async function mount() {
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, history: useHistory() };
  }
  let api!: ReturnType<typeof useProbe>;
  function Probe() {
    const probe = useProbe();
    useLayoutEffect(() => {
      api = probe;
      latestState.current = probe.store.getCurrentState();
    });
    return <canvas ref={probe.store.canvasRef} />;
  }
  render(
    <StoreProvider>
      <AutoSaveProvider>
        <Probe />
      </AutoSaveProvider>
    </StoreProvider>
  );
  loadDocument(api);
  // The startup read of the recovery slot settles before the first autosave is allowed.
  await act(async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
  return () => api;
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
}
/** Awaits a navigation while fake time keeps moving: the hook's own waits are timers too. */
async function untilSettled(navigation: Promise<unknown>) {
  let done = false;
  void navigation.then(
    () => (done = true),
    () => (done = true)
  );
  for (let i = 0; i < 200 && !done; i += 1) await advance(5);
  expect(done).toBe(true);
}
const stored = () => (slot.record as AutosaveRecord | null)?.metadata.historyIndex ?? null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  slot.record = null;
  writes.length = 0;
  saveAutosaveMock.mockClear();
  vi.spyOn(console, 'error');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a held navigation on the real store', () => {
  it('control: the document at C is dirty, autosave stores C, and an accepted Undo to B is stored after it', async () => {
    vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(true);
    const p = await mount();
    act(() => p().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true } as never));
    await advance(1_500);
    expect(stored()).toBe(3);
    await untilSettled(p().history.undo());
    await advance(15_000);
    expect(stored()).toBe(2);
    expect(writes).toEqual([3, 2]);
  });

  it('the Undo is parked before its pixels are accepted: nothing about B is encoded or written, and the refusal leaves C', async () => {
    vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(false);
    const held = holdNextPublish();
    const p = await mount();
    act(() => p().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true } as never));
    await advance(1_500);
    expect(writes).toEqual([3]);
    let navigation!: Promise<void>;
    await act(async () => {
      navigation = p().history.undo();
    });
    await advance(5);
    expect(held).toHaveLength(1);
    expect(p().store.getCurrentState().historyIndex).toBe(2); // the cursor moved; the pixels are not accepted
    expect(p().store.hasPendingHistoryReplayPresentation(p().store.documentId, p().store.documentRevision)).toBe(true);
    await advance(30_000);
    expect(writes).toEqual([3]); // B was never written while it was provisional
    held[0].release();
    await untilSettled(navigation);
    expect(p().store.getCurrentState().historyIndex).toBe(3); // the draw was refused and the store rolled back
    await advance(30_000);
    expect(writes).toEqual([3]);
    expect(stored()).toBe(3);
  });

  it('the Undo is parked, then accepted: B is stored without another edit once the navigation has settled', async () => {
    vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(true);
    const held = holdNextPublish();
    const p = await mount();
    act(() => p().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true } as never));
    await advance(1_500);
    let navigation!: Promise<void>;
    await act(async () => {
      navigation = p().history.undo();
    });
    await advance(30_000);
    expect(writes).toEqual([3]);
    held[0].release();
    await untilSettled(navigation);
    expect(p().store.hasPendingHistoryReplayPresentation(p().store.documentId, p().store.documentRevision)).toBe(false);
    await advance(2_000);
    expect(stored()).toBe(2);
    expect(writes).toEqual([3, 2]);
  });

  it('Undo accepted, then Redo parked: the cursor of the first C is provisional again, so it is not written; accepted, it is stored without another edit', async () => {
    vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(true);
    const held = holdNextPublish(1); // the Undo runs through; the Redo is parked
    const p = await mount();
    act(() => p().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true } as never));
    await advance(1_500);
    await untilSettled(p().history.undo());
    await advance(15_000);
    expect(writes).toEqual([3, 2]); // C, then the accepted Undo to B
    let navigation!: Promise<void>;
    await act(async () => {
      navigation = p().history.redo();
    });
    await advance(5);
    expect(held).toHaveLength(1);
    expect(p().store.getCurrentState().historyIndex).toBe(3); // the same cursor C had when it was stored
    expect(p().store.hasPendingHistoryReplayPresentation(p().store.documentId, p().store.documentRevision)).toBe(true);
    await advance(30_000);
    expect(writes).toEqual([3, 2]); // the slot still holds B: the returning cursor is not yet an accepted state
    expect(stored()).toBe(2);
    held[0].release();
    await untilSettled(navigation);
    await advance(15_000);
    expect(writes).toEqual([3, 2, 3]);
    expect(stored()).toBe(3);
  });

  describe('a rollback that cannot be dispatched (History error path)', () => {
    async function stuckAfterRefusedPaint() {
      vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(false);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      throwOnRollback();
      const p = await mount();
      act(() => p().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true } as never));
      await advance(1_500);
      expect(writes).toEqual([3]);
      let navigation!: Promise<void>;
      await act(async () => {
        navigation = p().history.undo();
      });
      await untilSettled(navigation);
      return p;
    }
    const pending = (p: Awaited<ReturnType<typeof mount>>) =>
      p().store.hasPendingHistoryReplayPresentation(p().store.documentId, p().store.documentRevision);

    it('autosave never writes the unaccepted state, keeps C, and says so once after a minute', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const p = await stuckAfterRefusedPaint();
      expect(p().store.getCurrentState().historyIndex).toBe(2); // the logical cursor moved and was not rolled back
      expect(pending(p)).toBe(true); // and the attempt was never ended: nothing cancelled or finalized it
      await advance(30_000);
      expect(warn).not.toHaveBeenCalled();
      await advance(60_000);
      expect(warn).toHaveBeenCalledTimes(1);
      await advance(60_000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(writes).toEqual([3]); // B was never written, and C stays stored
      expect(stored()).toBe(3);
    });

    it.fails(
      'DESIRED (History): a rollback that throws still ends its attempt, so nothing is left pending',
      async () => {
        const p = await stuckAfterRefusedPaint();
        expect(pending(p)).toBe(false);
      }
    );
  });
});
