import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { pageView } from '../open-physical-scope.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { createOpenTicket } from '../open-ticket.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { captureDocumentSlice, type DocumentSlice } from '../document-slice.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { clearTextRasterCache } from '../../tools/text.ts';
import { releaseParked } from '../../__tests__/fixtures/parked-release.ts';

/**
 * PEWORK-951 independent review (read-only reviewer, proposed tests). Goes through the real provider and reducer, like
 * StoreContext.park-switch.test.tsx, and uses its own document ids (`r951-*`) because the asset registry is a process-wide
 * singleton whose tombstones outlive a test.
 *
 * Two kinds of test live here:
 *  - plain tests kill mutants that survive the landed + follow-up tests (see the mutation table in the review report);
 *  - `it.fails` TRIPWIRES pin KNOWN DEFECTS. They pass today because the assertion fails; they turn red when the defect is
 *    fixed, at which point they must be flipped to plain `it`.
 */
const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
const BOOM = new Error('boom');

function photoLayers(tag: string): LayersRecord {
  const make = (id: string, order: number, isBedrock: boolean): Layer =>
    ({
      ...createMockLayer({ id, name: `${tag}-${id}`, order, isBedrock, pos: { x: 0, y: 0, width: 800, height: 600 } }),
      source: {
        kind: 'blank',
        color: '#ffffff',
        opacity: 1,
        isBedrock,
        ...(isBedrock ? { size: { width: 800, height: 600 } } : { pos: { x: 0, y: 0, width: 800, height: 600 } }),
      },
    }) as Layer;
  return { base: make('base', 0, true), target: make('target', 1, false) };
}

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

type Harness = { current: ReturnType<typeof useHarness> };

function openPhoto(result: Harness, documentId: string, tag: string, retainOutgoing: boolean) {
  const layers = photoLayers(tag);
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        retainOutgoing,
        history: [
          {
            id: `baseline-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: 'photo.jpg' },
      },
    });
  });
}

const live = (result: Harness) => result.current.store.getCurrentState();
const leave = (result: Harness): DocumentSlice => captureDocumentSlice(live(result));
const release = (result: Harness, documentId: string) =>
  act(() => {
    result.current.dispatch(releaseParked(documentId));
  });
const close = (result: Harness) =>
  act(() => {
    result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
  });

function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  return result;
}

/** A raster the registry will adopt and later close; `close` is the injection point for a throw mid-disposal. */
function ownedBitmap() {
  return { width: 4, height: 4, close: vi.fn() };
}
const asBitmap = (stub: ReturnType<typeof ownedBitmap>) => stub as unknown as ImageBitmap;

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

// The close reducer's side effect on the text raster cache is otherwise invisible; wrap the real function so it still runs.
vi.mock('../../tools/text.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/text.ts')>();
  return { ...actual, clearTextRasterCache: vi.fn(actual.clearTextRasterCache) };
});

// The common physical retirement ledger survives provider teardown. A deliberate close fault must
// not contaminate the next coverage case; only remove fixture-owned failures, then retry real debt.
const faultRecovery = new Set<() => void>();
beforeEach(() => {
  expect(pageView().hasUnsettledMemory()).toBe(false);
});
afterEach(() => {
  try {
    cleanup();
  } finally {
    try {
      for (const recover of faultRecovery) recover();
      if (pageView().hasUnsettledMemory()) {
        expect(faultRecovery.size).toBeGreaterThan(0);
        expect(pageView().retryUnsettledMemory()).toBe(false);
      }
      expect(pageView().heavyHeld()).toBe(false);
    } finally {
      faultRecovery.clear();
      // mockReset returns the wrapper to the real implementation it was created with.
      vi.mocked(clearTextRasterCache).mockReset();
      vi.restoreAllMocks();
    }
  }
});

describe('CLOSE_LIVE_DOCUMENT: what the dispatcher itself does, and in what order', () => {
  // Mutants killed: M05 (dispatcher dispose dropped; the provider's effect cleanup otherwise satisfies calls[0]), M27 (dispose twice),
  // M02/M03 (latestStateRef published before dispose).
  it('disposes the live id exactly once from inside the dispatch, while the live state still names that document', () => {
    const registry = getAssetRegistry();
    const original = registry.disposeDocument.bind(registry);
    const seen: Array<{ id: string; liveId: string }> = [];
    let inDispatch = false;
    const result = setup();
    openPhoto(result, 'r951-order-a', 'A', false);
    vi.spyOn(registry, 'disposeDocument').mockImplementation((id: string) => {
      if (inDispatch) seen.push({ id, liveId: live(result).documentId });
      original(id);
    });

    act(() => {
      inDispatch = true;
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
      inDispatch = false;
    });

    expect(seen).toEqual([{ id: 'r951-order-a', liveId: 'r951-order-a' }]);
    expect(live(result).documentId).toBe('uninitialized');
  });

  // Mutants killed: M18 (cache clear dropped) and M23 (cache clear moved before dispose).
  it('clears the text raster cache once, AFTER disposing; a close that fails in dispose or reducer, or is refused, clears nothing', () => {
    const registry = getAssetRegistry();
    const original = registry.disposeDocument.bind(registry);
    const order: string[] = [];
    const result = setup();
    openPhoto(result, 'r951-text-a', 'A', false);
    const dispose = vi.spyOn(registry, 'disposeDocument').mockImplementation((id: string) => {
      order.push('dispose');
      original(id);
    });
    vi.mocked(clearTextRasterCache).mockImplementation(() => {
      order.push('clear');
    });
    vi.mocked(clearTextRasterCache).mockClear();

    // A refused close (nothing to close) does not touch the cache.
    const empty = setup();
    close(empty);
    expect(clearTextRasterCache).not.toHaveBeenCalled();

    // A close whose dispose throws does not touch it either: the document is still live.
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });
    expect(() => close(result)).toThrow(BOOM);
    expect(clearTextRasterCache).not.toHaveBeenCalled();
    expect(live(result).documentId).toBe('r951-text-a');

    order.length = 0;
    close(result);
    expect(clearTextRasterCache).toHaveBeenCalledTimes(1);
    expect(order.slice(0, 2)).toEqual(['dispose', 'clear']);
  });

  // Mutant killed: M22 (rawDispatch moved before dispose).
  it('a close whose dispose throws also leaves what React renders untouched, not only the dispatcher state', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'r951-render-a', 'A', false);
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });

    // The throw is caught INSIDE the act scope: an act whose callback throws discards its queued update, which would hide a
    // rawDispatch that ran before the dispose. In the app the dispatcher's caller catches, and React still flushes what was queued.
    let thrown: unknown;
    act(() => {
      try {
        result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
      } catch (error) {
        thrown = error;
      }
    });

    expect(thrown).toBe(BOOM);
    expect(result.current.store.documentId).toBe('r951-render-a');
    expect(result.current.store.hasImage).toBe(true);
    expect(live(result).documentId).toBe('r951-render-a');
  });
});

describe('a failed release is retryable only as a dispatch, and it blocks closing the live document meanwhile', () => {
  it('RELEASE that throws leaves the id parked: CLOSE_LIVE_DOCUMENT stays refused (and disposes nothing) until a retry succeeds', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'r951-stuck-a', 'A', false);
    openPhoto(result, 'r951-stuck-b', 'B', true);
    const before = live(result);
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });

    expect(() => release(result, 'r951-stuck-a')).toThrow(BOOM);
    dispose.mockClear();

    close(result);
    expect(live(result)).toBe(before);
    expect(dispose).not.toHaveBeenCalled();

    release(result, 'r951-stuck-a');
    expect(dispose).toHaveBeenCalledWith('r951-stuck-a');
    close(result);
    expect(live(result).documentId).toBe('uninitialized');
    expect(dispose).toHaveBeenCalledWith('r951-stuck-b');
  });
});

describe('provider teardown with several parked documents (neighbour of the PEWORK-951 code)', () => {
  // Mutant killed: M65 (loop stops after the first parked id). The landed test parks ONE document under a title that says "every".
  it('disposes and releases every parked document, not only the first', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const releaseScope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    openPhoto(result, 'r951-down-a', 'A', false);
    openPhoto(result, 'r951-down-b', 'B', true);
    openPhoto(result, 'r951-down-c', 'C', true);

    unmount();

    for (const id of ['r951-down-a', 'r951-down-b', 'r951-down-c']) {
      expect(dispose).toHaveBeenCalledWith(id);
      expect(releaseScope).toHaveBeenCalledWith(id);
    }
  });
});

describe('disposal failure recovery', () => {
  it('refuses reentrant switching during a parked release', () => {
    const result = setup();
    openPhoto(result, 'r1055-switch-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'r1055-switch-b', 'B', true);
    getAssetRegistry().attachDocumentRelease('r1055-switch-a', () => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    release(result, 'r1055-switch-a');
    expect(live(result).documentId).toBe('r1055-switch-b');
  });

  it('refuses switching to a failed release and permits retry', () => {
    const scope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const result = setup();
    openPhoto(result, 'r1055-fail-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'r1055-fail-b', 'B', true);
    scope.mockImplementationOnce(() => {
      throw BOOM;
    });
    expect(() => release(result, 'r1055-fail-a')).toThrow(BOOM);
    act(() => result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } }));
    expect(live(result).documentId).toBe('r1055-fail-b');
    release(result, 'r1055-fail-a');
    close(result);
    expect(live(result).documentId).toBe('uninitialized');
  });

  it('continues releasing assets after a close callback throws', () => {
    const registry = getAssetRegistry();
    const result = setup();
    openPhoto(result, 'r1055-assets-a', 'A', false);
    openPhoto(result, 'r1055-assets-b', 'B', true);
    const first = ownedBitmap();
    const second = ownedBitmap();
    first.close.mockImplementationOnce(() => {
      throw BOOM;
    });
    registry.registerBaseline('r1055-assets-a', asBitmap(first));
    registry.registerBaseline('r1055-assets-a', asBitmap(second));
    expect(() => release(result, 'r1055-assets-a')).toThrow(BOOM);
    expect(second.close).toHaveBeenCalledTimes(1);
    release(result, 'r1055-assets-a');
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  it('leaves a tombstoned live document after partial close, completing the state transition', () => {
    const registry = getAssetRegistry();
    const result = setup();
    openPhoto(result, 'r1055-close-a', 'A', false);
    const first = ownedBitmap();
    const second = ownedBitmap();
    first.close.mockImplementationOnce(() => {
      throw BOOM;
    });
    registry.registerBaseline('r1055-close-a', asBitmap(first));
    registry.registerBaseline('r1055-close-a', asBitmap(second));
    expect(() => close(result)).toThrow(BOOM);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(live(result).documentId).toBe('uninitialized');
  });

  it('allows an unrelated parked release during live disposal', () => {
    const registry = getAssetRegistry();
    const result = setup();
    openPhoto(result, 'r1055-nested-a', 'A', false);
    openPhoto(result, 'r1055-nested-b', 'B', true);
    const bitmap = ownedBitmap();
    registry.registerBaseline('r1055-nested-a', asBitmap(bitmap));
    registry.attachDocumentRelease('r1055-nested-b', () => {
      result.current.dispatch(releaseParked('r1055-nested-a'));
    });
    openPhoto(result, 'r1055-nested-c', 'C', false);
    expect(live(result).documentId).toBe('r1055-nested-c');
    expect(bitmap.close).toHaveBeenCalledTimes(1);
    close(result);
    expect(live(result).documentId).toBe('uninitialized');
  });

  it('refuses reentrant document changes while replacing a partially disposed live document', () => {
    const registry = getAssetRegistry();
    const result = setup();
    openPhoto(result, 'r1055-replace-a', 'A', false);
    const first = ownedBitmap();
    const second = ownedBitmap();
    first.close.mockImplementationOnce(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
      throw BOOM;
    });
    registry.registerBaseline('r1055-replace-a', asBitmap(first));
    registry.registerBaseline('r1055-replace-a', asBitmap(second));
    expect(() => openPhoto(result, 'r1055-replace-b', 'B', false)).toThrow(BOOM);
    expect(live(result).documentId).toBe('r1055-replace-b');
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  it('attempts every parked document during teardown even when disposal throws', () => {
    const registry = getAssetRegistry();
    const original = registry.disposeDocument.bind(registry);
    const dispose = vi.spyOn(registry, 'disposeDocument');
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    openPhoto(result, 'r1055-down-a', 'A', false);
    openPhoto(result, 'r1055-down-b', 'B', true);
    openPhoto(result, 'r1055-down-c', 'C', true);
    dispose.mockImplementation((id) => {
      if (id === 'r1055-down-a') throw BOOM;
      original(id);
    });
    try {
      unmount();
    } catch {
      /* React surfaces cleanup errors. */
    }
    expect(dispose).toHaveBeenCalledWith('r1055-down-b');
  });
});

describe('a parked photo keeps its memory charge until it is really released (PEWORK-581)', () => {
  function parkedWithCharge(tag: string) {
    const result = setup();
    openPhoto(result, `p581-${tag}-a`, 'A', false);
    openPhoto(result, `p581-${tag}-b`, 'B', true);
    const returned = vi.fn();
    getAssetRegistry().attachDocumentRelease(`p581-${tag}-a`, returned);
    return { result, id: `p581-${tag}-a`, returned };
  }

  it('returns the charge after the bitmaps are closed, not before', () => {
    const { result, id, returned } = parkedWithCharge('order');
    const closed = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');

    release(result, id);

    expect(returned).toHaveBeenCalledTimes(1);
    expect(closed.mock.invocationCallOrder.at(-1)!).toBeLessThan(returned.mock.invocationCallOrder[0]!);
  });

  /** A parked photo owning one presentation bitmap whose `close` throws the first time. */
  function parkedWithFailingBitmap(tag: string) {
    const view = renderHook(useHarness, { wrapper: StoreProvider });
    const { result } = view;
    const id = `p581-${tag}-a`;
    openPhoto(result, id, 'A', false);
    const close = vi.fn().mockImplementationOnce(() => {
      throw BOOM;
    });
    faultRecovery.add(() => {
      close.mockImplementation(() => undefined);
    });
    act(() => {
      result.current.store.adoptLayerBitmaps([{ width: 800, height: 600, close } as unknown as ImageBitmap]);
    });
    openPhoto(result, `p581-${tag}-b`, 'B', true);
    const returned = vi.fn();
    getAssetRegistry().attachDocumentRelease(id, returned);
    return { ...view, id, returned, close };
  }

  it('keeps the charge when a bitmap close throws, also after a retry that removes the photo', () => {
    const { result, id, returned, close } = parkedWithFailingBitmap('close');

    expect(() => release(result, id)).toThrow(BOOM);
    expect(returned).not.toHaveBeenCalled();

    // The retry has nothing left to close: it may drop the photo, but the bitmap was never confirmed closed.
    release(result, id);
    release(result, id);
    expect(close).toHaveBeenCalledTimes(1);
    expect(returned).not.toHaveBeenCalled();
  });

  it('retains a failed parked release across unmount until the physical bitmap settles', () => {
    const { result, unmount, id, returned } = parkedWithFailingBitmap('down');
    expect(() => release(result, id)).toThrow(BOOM);
    const closed = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');

    unmount();

    expect(returned).not.toHaveBeenCalled();
    expect(pageView().hasUnsettledMemory()).toBe(true);
    for (const recover of faultRecovery) recover();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(returned).toHaveBeenCalledTimes(1);
    const own = closed.mock.calls.findIndex(([documentId]) => documentId === id);
    expect(closed.mock.invocationCallOrder[own]!).toBeLessThan(returned.mock.invocationCallOrder[0]!);
  });

  it('retains a failed parked release after a logical retry and unmount until physical settlement', () => {
    const { result, unmount, id, returned } = parkedWithFailingBitmap('retried');
    expect(() => release(result, id)).toThrow(BOOM);
    release(result, id);
    expect(returned).not.toHaveBeenCalled();

    unmount();

    expect(returned).not.toHaveBeenCalled();
    expect(pageView().hasUnsettledMemory()).toBe(true);
    for (const recover of faultRecovery) recover();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(returned).toHaveBeenCalledTimes(1);
  });
});

describe('the live photo keeps its memory charge until its bitmap is closed (PEWORK-1457)', () => {
  const BYTES = 4 * 4 * 4;

  /** A ledger with room for exactly one photo, so a reservation succeeding means that the charge was given back. */
  function onePhotoLedger() {
    const ledger = new WorkspaceMemoryLedger(BYTES);
    const canReserve = () => {
      const probe = reserveForHolder(ledger, BYTES);
      if (probe.ok) probe.pending.fail();
      return probe.ok;
    };
    return { ledger, canReserve };
  }

  /** The Add Photo order: the charge is bound to the document, then it is published and its bitmap adopted. */
  function openCharged(
    result: Harness,
    { ledger, canReserve }: ReturnType<typeof onePhotoLedger>,
    documentId: string,
    { retain = false, fault }: { retain?: boolean; fault?: Error } = {}
  ) {
    const admittedDuringClose: boolean[] = [];
    const bitmap = ownedBitmap();
    let failure = fault;
    if (failure)
      faultRecovery.add(() => {
        failure = undefined;
      });
    bitmap.close.mockImplementation(() => {
      admittedDuringClose.push(canReserve());
      if (failure) throw failure;
    });
    const reserved = reserveForHolder(ledger, BYTES);
    if (!reserved.ok) throw new Error('test reservation failed');
    const ticket = createOpenTicket(reserved.pending, getAssetRegistry());
    expect(ticket.adopt(documentId, asBitmap(bitmap), 4, 4).ok).toBe(true);
    openPhoto(result, documentId, documentId, retain);
    act(() => {
      result.current.store.adoptLayerBitmaps([asBitmap(bitmap)]);
    });
    return { bitmap, ticket, admittedDuringClose };
  }

  function mount() {
    const view = renderHook(useHarness, { wrapper: StoreProvider });
    return { ...view, memory: onePhotoLedger() };
  }

  type View = ReturnType<typeof mount>;

  const departures: Array<[string, (view: View) => void]> = [
    ['the last photo is closed', ({ result }) => close(result)],
    ['Open or New replaces it', ({ result }) => openPhoto(result, 'p1457-next', 'next', false)],
    ['the provider is torn down', ({ unmount }) => unmount()],
  ];

  it.each(departures)('returns the charge only after the bitmap is closed when %s', (name, depart) => {
    const view = mount();
    const photo = openCharged(view.result, view.memory, `p1457-order-${name}`);
    expect(view.memory.canReserve()).toBe(false);

    depart(view);

    expect(photo.bitmap.close).toHaveBeenCalledTimes(1);
    expect(photo.admittedDuringClose).toEqual([false]);
    expect(photo.ticket.state).toBe('released');
    expect(view.memory.canReserve()).toBe(true);
  });

  it.each(departures)('keeps the charge and logs when the close throws as %s', (name, depart) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = mount();
    const id = `p1457-throw-${name}`;
    const photo = openCharged(view.result, view.memory, id, { fault: BOOM });

    depart(view);

    expect(photo.bitmap.close).toHaveBeenCalledTimes(1);
    expect(photo.ticket.state).toBe('adopted');
    expect(view.memory.canReserve()).toBe(false);
    expect(logged.mock.calls.some((call) => call.includes(BOOM))).toBe(true);
    if (name !== 'the provider is torn down') {
      expect(live(view.result).documentId).not.toBe(id);
      // Nothing retries the close or forgets the charge later.
      view.unmount();
      expect(photo.bitmap.close).toHaveBeenCalledTimes(1);
      expect(view.memory.canReserve()).toBe(false);
    }
    // Logical close/teardown did not free the backing; independently retry only the exact pending receipt.
    expect(pageView().hasUnsettledMemory()).toBe(true);
    for (const recover of faultRecovery) recover();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(photo.bitmap.close).toHaveBeenCalledTimes(2);
    expect(photo.admittedDuringClose).toEqual([false, false]);
    expect(photo.ticket.state).toBe('released');
    expect(view.memory.canReserve()).toBe(true);
  });

  it('leaves the other photos alone when one close throws at teardown', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = mount();
    const other = onePhotoLedger();
    const broken = openCharged(view.result, view.memory, 'p1457-pair-a', { fault: BOOM });
    const sound = openCharged(view.result, other, 'p1457-pair-b', { retain: true });

    view.unmount();

    expect(broken.ticket.state).toBe('adopted');
    expect(broken.bitmap.close).toHaveBeenCalledTimes(1);
    expect(view.memory.canReserve()).toBe(false);
    expect(sound.admittedDuringClose).toEqual([false]);
    expect(sound.bitmap.close).toHaveBeenCalledTimes(1);
    expect(sound.ticket.state).toBe('released');
    expect(other.canReserve()).toBe(true);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    for (const recover of faultRecovery) recover();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(broken.bitmap.close).toHaveBeenCalledTimes(2);
    expect(broken.ticket.state).toBe('released');
    expect(view.memory.canReserve()).toBe(true);
    expect(sound.bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('returns a parked photo charge at teardown only after its bitmap is closed', () => {
    const view = mount();
    const photo = openCharged(view.result, view.memory, 'p1457-parked-a');
    openPhoto(view.result, 'p1457-parked-b', 'B', true);

    view.unmount();

    expect(photo.admittedDuringClose).toEqual([false]);
    expect(view.memory.canReserve()).toBe(true);
  });

  it.each([false, true])('keeps parked charge through failed retirement and teardown (retry=%s)', (retry) => {
    const view = mount();
    const id = `p2032-retry-${retry}-a`;
    const photo = openCharged(view.result, view.memory, id, { fault: BOOM });
    openPhoto(view.result, `p2032-retry-${retry}-b`, 'B', true);

    expect(() => release(view.result, id)).toThrow(BOOM);
    expect(photo.ticket.state).toBe('adopted');
    expect(view.memory.canReserve()).toBe(false);
    if (retry) release(view.result, id);
    view.unmount();

    expect(photo.bitmap.close).toHaveBeenCalledTimes(1);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(photo.ticket.state).toBe('adopted');
    expect(view.memory.canReserve()).toBe(false);
    for (const recover of faultRecovery) recover();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(photo.bitmap.close).toHaveBeenCalledTimes(2);
    expect(photo.admittedDuringClose).toEqual([false, false]);
    expect(photo.ticket.state).toBe('released');
    expect(view.memory.canReserve()).toBe(true);
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(photo.bitmap.close).toHaveBeenCalledTimes(2);
  });

  it('does not strand an unrelated charge while a parked retirement is unsettled', () => {
    const view = mount();
    const other = onePhotoLedger();
    const broken = openCharged(view.result, view.memory, 'p2032-other-a', { fault: BOOM });
    const sound = openCharged(view.result, other, 'p2032-other-b', { retain: true });
    expect(() => release(view.result, 'p2032-other-a')).toThrow(BOOM);
    view.unmount();

    expect(sound.ticket.state).toBe('released');
    expect(sound.admittedDuringClose).toEqual([false]);
    expect(other.canReserve()).toBe(true);
    expect(broken.ticket.state).toBe('adopted');
    expect(view.memory.canReserve()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    for (const recover of faultRecovery) recover();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(broken.admittedDuringClose).toEqual([false, false]);
    expect(broken.ticket.state).toBe('released');
    expect(view.memory.canReserve()).toBe(true);
  });

  it('keeps the charge until teardown when the closing disposal tombstones and then throws', () => {
    const view = mount();
    const photo = openCharged(view.result, view.memory, 'p1457-partial');
    const registry = getAssetRegistry();
    const dispose = registry.disposeDocument.bind(registry);
    vi.spyOn(registry, 'disposeDocument').mockImplementationOnce((id) => {
      dispose(id);
      throw BOOM;
    });

    act(() => {
      expect(() => view.result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' })).toThrow(BOOM);
    });

    expect(photo.bitmap.close).toHaveBeenCalledTimes(1);
    expect(photo.ticket.state).toBe('adopted');
    expect(view.memory.canReserve()).toBe(false);
    view.unmount();
    expect(view.memory.canReserve()).toBe(true);
  });

  it('returns the charge when the provider goes before the close has rendered', () => {
    const view = mount();
    const photo = openCharged(view.result, view.memory, 'p1457-unrendered-close');

    act(() => {
      view.result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
      view.unmount();
    });

    expect(photo.admittedDuringClose).toEqual([false]);
    expect(view.memory.canReserve()).toBe(true);
  });

  it('closes and pays back a photo that was replaced before it ever rendered', () => {
    const view = mount();
    openPhoto(view.result, 'p1457-batch-a', 'A', false);
    const reserved = reserveForHolder(view.memory.ledger, BYTES);
    if (!reserved.ok) throw new Error('test reservation failed');
    const bitmap = ownedBitmap();
    const admittedDuringClose: boolean[] = [];
    bitmap.close.mockImplementation(() => admittedDuringClose.push(view.memory.canReserve()));
    const ticket = createOpenTicket(reserved.pending, getAssetRegistry());
    ticket.adopt('p1457-batch-b', asBitmap(bitmap), 4, 4);

    act(() => {
      const { dispatch, store } = view.result.current;
      const replace = (documentId: string) =>
        dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: { documentId, history: [], updates: { layers: {}, hasImage: true } },
        });
      replace('p1457-batch-b');
      store.adoptLayerBitmaps([asBitmap(bitmap)]);
      replace('p1457-batch-c');
    });

    expect(admittedDuringClose).toEqual([false]);
    expect(view.memory.canReserve()).toBe(true);
  });

  /** A and a retained B publish one bitmap, charged to A. */
  function sharedPair(tag: string, fault?: Error) {
    const view = mount();
    const photo = openCharged(view.result, view.memory, `p1457-${tag}-a`, { fault });
    openPhoto(view.result, `p1457-${tag}-b`, 'B', true);
    act(() => {
      view.result.current.store.adoptLayerBitmaps([asBitmap(photo.bitmap)]);
    });
    return { view, photo, a: `p1457-${tag}-a`, b: `p1457-${tag}-b` };
  }

  it('neither closes a shared bitmap early nor returns its charge when the parked owner is released', () => {
    const { view, photo, a } = sharedPair('shared');

    release(view.result, a);
    expect(photo.bitmap.close).not.toHaveBeenCalled();
    expect(view.memory.canReserve()).toBe(false);

    close(view.result);
    expect(photo.admittedDuringClose).toEqual([false]);
    expect(view.memory.canReserve()).toBe(true);
  });

  it('retains the shared charge when the last owner fails to retire the bitmap', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { view, photo, a } = sharedPair('shared-fault', BOOM);
    release(view.result, a);
    expect(photo.bitmap.close).not.toHaveBeenCalled();
    expect(view.memory.canReserve()).toBe(false);

    close(view.result);
    expect(photo.bitmap.close).toHaveBeenCalledTimes(1);
    expect(photo.ticket.state).toBe('adopted');
    expect(view.memory.canReserve()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    view.unmount();
    expect(view.memory.canReserve()).toBe(false);
    for (const recover of faultRecovery) recover();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(photo.admittedDuringClose).toEqual([false, false]);
    expect(photo.ticket.state).toBe('released');
    expect(view.memory.canReserve()).toBe(true);
  });

  it('keeps the charge of a replaced photo while a parked photo still shows its bitmap', () => {
    const view = mount();
    const photo = openCharged(view.result, view.memory, 'p1457-replaced-a');
    const sliceA = leave(view.result);
    openPhoto(view.result, 'p1457-replaced-b', 'B', true);
    act(() => {
      view.result.current.store.adoptLayerBitmaps([asBitmap(photo.bitmap)]);
    });
    act(() => {
      view.result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: sliceA } });
    });
    expect(live(view.result).documentId).toBe('p1457-replaced-a');
    expect(photo.bitmap.close).not.toHaveBeenCalled();
    openPhoto(view.result, 'p1457-replaced-c', 'C', false);

    expect(live(view.result).documentId).toBe('p1457-replaced-c');
    expect(photo.bitmap.close).not.toHaveBeenCalled();
    expect(view.memory.canReserve()).toBe(false);

    release(view.result, 'p1457-replaced-b');
    expect(photo.admittedDuringClose).toEqual([false]);
    expect(view.memory.canReserve()).toBe(true);
  });
});
