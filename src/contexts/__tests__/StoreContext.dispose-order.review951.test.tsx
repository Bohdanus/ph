import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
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
  const [store, dispatch] = useStore();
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
    result.current.dispatch({ type: 'RELEASE_PARKED_DOCUMENT', payload: { documentId } });
  });
const close = (result: Harness) =>
  act(() => {
    result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
  });

function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  return result;
}

/** True when the registry treats the document as disposed: a release attached to it runs immediately. */
function isTombstoned(documentId: string): boolean {
  let ran = false;
  getAssetRegistry().attachDocumentRelease(documentId, () => {
    ran = true;
  });
  return ran;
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

afterEach(() => {
  // mockReset returns the wrapper to the real implementation it was created with.
  vi.mocked(clearTextRasterCache).mockReset();
  vi.restoreAllMocks();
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

/**
 * ------------------------------------------------------------------------------------------------------------------------------
 * TRIPWIRES for KNOWN DEFECTS. Each is `it.fails`: it passes today because its assertion fails. If one turns red, the defect was
 * fixed (or the scenario stopped reproducing): read the failure, then flip it to a plain `it`.
 * Each has been run once as a plain `it` to confirm it fails on the assertion quoted in its comment, not on setup.
 * ------------------------------------------------------------------------------------------------------------------------------
 */
describe('TRIPWIRES: known order-safety defects around RELEASE_PARKED_DOCUMENT and CLOSE_LIVE_DOCUMENT', () => {
  // Admitted by the card ("a SWITCH_DOCUMENT to it is admitted onto a document whose registry assets are disposed").
  // Plain-run failure: expected true to be false (switched onto a tombstoned document).
  it.fails(
    'TRIPWIRE: after a presentation release throws, a switch to that parked id is refused or the document is not disposed',
    () => {
      const releaseScope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
      const result = setup();
      openPhoto(result, 'r951-t1-a', 'A', false);
      const a = leave(result);
      openPhoto(result, 'r951-t1-b', 'B', true);
      releaseScope.mockImplementationOnce(() => {
        throw BOOM;
      });
      expect(() => release(result, 'r951-t1-a')).toThrow(BOOM);

      act(() => {
        result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
      });

      const liveOnADisposedDocument = live(result).documentId === 'r951-t1-a' && isTombstoned('r951-t1-a');
      expect(liveOnADisposedDocument).toBe(false);
    }
  );

  // Plain-run failure: expected 'r951-t5-a' to be 'r951-t5-b'. Hazard introduced by deleting the id LAST: anything that runs
  // during disposeDocument (registry release callbacks run there) can still switch to the id being released.
  it.fails('TRIPWIRE: a document-release callback that dispatches a switch to the id being released is refused', () => {
    const result = setup();
    openPhoto(result, 'r951-t5-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'r951-t5-b', 'B', true);
    getAssetRegistry().attachDocumentRelease('r951-t5-a', () => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });

    release(result, 'r951-t5-a');

    expect(live(result).documentId).toBe('r951-t5-b');
  });

  // Admitted by the card ("a throw midway through disposeDocument still leaks partially") but stronger than stated: the retry
  // that the comment promises cannot finish the job, because the first attempt already tombstoned the document.
  // Plain-run failure: expected "spy" to be called 1 times, but got 0 times (the second asset is never closed).
  it.fails(
    'TRIPWIRE: RELEASE whose registry disposal throws midway: the retry releases the assets the first attempt never reached',
    () => {
      const registry = getAssetRegistry();
      const result = setup();
      openPhoto(result, 'r951-t3-a', 'A', false);
      openPhoto(result, 'r951-t3-b', 'B', true);
      const first = ownedBitmap();
      const second = ownedBitmap();
      first.close.mockImplementationOnce(() => {
        throw BOOM;
      });
      registry.registerBaseline('r951-t3-a', asBitmap(first));
      registry.registerBaseline('r951-t3-a', asBitmap(second));
      expect(() => release(result, 'r951-t3-a')).toThrow(BOOM);

      release(result, 'r951-t3-a');

      expect(first.close).toHaveBeenCalledTimes(1);
      expect(second.close).toHaveBeenCalledTimes(1);
    }
  );

  // Same, for a close. The document stays LIVE (latestStateRef unchanged) while the registry has already tombstoned it.
  // Plain-run failure: expected "spy" to be called 1 times, but got 0 times.
  it.fails(
    'TRIPWIRE: CLOSE whose registry disposal throws midway: the retry releases the assets the first attempt never reached',
    () => {
      const registry = getAssetRegistry();
      const result = setup();
      openPhoto(result, 'r951-t2-a', 'A', false);
      const first = ownedBitmap();
      const second = ownedBitmap();
      first.close.mockImplementationOnce(() => {
        throw BOOM;
      });
      registry.registerBaseline('r951-t2-a', asBitmap(first));
      registry.registerBaseline('r951-t2-a', asBitmap(second));
      expect(() => close(result)).toThrow(BOOM);
      expect(live(result).documentId).toBe('r951-t2-a');

      close(result);

      expect(live(result).documentId).toBe('uninitialized');
      expect(second.close).toHaveBeenCalledTimes(1);
    }
  );

  // Plain-run failure: expected true to be false. A failed close leaves a LIVE document that the registry already regards as disposed.
  it.fails('TRIPWIRE: a close whose registry disposal throws does not leave the still-live document tombstoned', () => {
    const registry = getAssetRegistry();
    const result = setup();
    openPhoto(result, 'r951-t7-a', 'A', false);
    const stub = ownedBitmap();
    stub.close.mockImplementationOnce(() => {
      throw BOOM;
    });
    registry.registerBaseline('r951-t7-a', asBitmap(stub));
    expect(() => close(result)).toThrow(BOOM);
    expect(live(result).documentId).toBe('r951-t7-a');

    expect(isTombstoned('r951-t7-a')).toBe(false);
  });

  // Plain-run failure: expected "spy" to be called with arguments: [ 'r951-t6-b' ]. The teardown loop has no per-id try/catch, so
  // the first parked id that throws strands every later one (and the id set is never cleared).
  it.fails('TRIPWIRE: provider teardown still disposes the other parked documents when one dispose throws', () => {
    const registry = getAssetRegistry();
    const original = registry.disposeDocument.bind(registry);
    const dispose = vi.spyOn(registry, 'disposeDocument');
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    openPhoto(result, 'r951-t6-a', 'A', false);
    openPhoto(result, 'r951-t6-b', 'B', true);
    openPhoto(result, 'r951-t6-c', 'C', true);
    dispose.mockImplementation((id: string) => {
      if (id === 'r951-t6-a') throw BOOM;
      original(id);
    });

    try {
      unmount();
    } catch {
      // React rethrows a cleanup error after it has run the remaining cleanups; the assertion below is about what ran.
    }

    expect(dispose).toHaveBeenCalledWith('r951-t6-a');
    expect(dispose).toHaveBeenCalledWith('r951-t6-b');
  });
});
