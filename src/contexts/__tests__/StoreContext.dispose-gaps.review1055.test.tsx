import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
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
 * PEWORK-1055 independent review: tests that kill the StoreContext mutants which survive the landed tests (see the review
 * report). Ids are `g1055-*` because the asset registry is a process-wide singleton whose tombstones outlive a test.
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

function payload(
  documentId: string,
  tag: string,
  retainOutgoing: boolean
): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = photoLayers(tag);
  return {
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
  };
}

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

type Harness = { current: ReturnType<typeof useHarness> };

function openPhoto(result: Harness, documentId: string, tag: string, retainOutgoing: boolean) {
  act(() => {
    result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(documentId, tag, retainOutgoing) });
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
const switchTo = (result: Harness, incoming: DocumentSlice) =>
  act(() => {
    result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
  });
const setup = () => renderHook(useHarness, { wrapper: StoreProvider }).result;

function ownedBitmap() {
  return { width: 4, height: 4, close: vi.fn() };
}
const asBitmap = (stub: ReturnType<typeof ownedBitmap>) => stub as unknown as ImageBitmap;

/** Runs `fn` and reports whether it threw and what, so a falsy thrown value is not mistaken for "did not throw". */
function attempt(fn: () => void): { threw: boolean; value: unknown } {
  try {
    fn();
  } catch (value) {
    return { threw: true, value };
  }
  return { threw: false, value: undefined };
}

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});
vi.mock('../../tools/text.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/text.ts')>();
  return { ...actual, clearTextRasterCache: vi.fn(actual.clearTextRasterCache) };
});

afterEach(() => {
  vi.mocked(clearTextRasterCache).mockReset();
  vi.restoreAllMocks();
});

describe('release markers (PEWORK-1055 review)', () => {
  // Mutant: `releasing.delete(id)` dropped after a successful release. The id then stays refused for ever.
  it('lets a successfully released id be opened again: the releasing marker does not outlive the release', () => {
    const result = setup();
    openPhoto(result, 'g1055-reuse-a', 'A', false);
    openPhoto(result, 'g1055-reuse-b', 'B', true);
    release(result, 'g1055-reuse-a');
    openPhoto(result, 'g1055-reuse-a', 'A again', false);
    expect(live(result).documentId).toBe('g1055-reuse-a');
  });

  // Mutant: the "already in progress" refusal dropped. A callback that releases the id being released then runs the release
  // (and the presentation release) a second time from inside the first.
  it('refuses a release of the same id from inside its own release, so the presentation scope is released once', () => {
    const registry = getAssetRegistry();
    const scope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const result = setup();
    openPhoto(result, 'g1055-dup-a', 'A', false);
    openPhoto(result, 'g1055-dup-b', 'B', true);
    registry.attachDocumentRelease('g1055-dup-a', () => {
      result.current.dispatch(releaseParked('g1055-dup-a'));
    });
    release(result, 'g1055-dup-a');
    expect(scope.mock.calls.filter(([id]) => id === 'g1055-dup-a')).toHaveLength(1);
    // The common root refuses the nested retirement before disposal, without creating false failure debt.
    expect(registry.releaseFailures.some((f) => f.documentId === 'g1055-dup-a')).toBe(false);
  });

  // Mutants: the presentation release is dropped after a partial registry failure (flag forced false, or the steps run as a plain
  // sequence so the registry's throw skips them).
  it('still releases the presentation records of a parked document whose registry disposal threw after starting', () => {
    const scope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const result = setup();
    openPhoto(result, 'g1055-pres-a', 'A', false);
    openPhoto(result, 'g1055-pres-b', 'B', true);
    const bad = ownedBitmap();
    bad.close.mockImplementationOnce(() => {
      throw BOOM;
    });
    getAssetRegistry().registerBaseline('g1055-pres-a', asBitmap(bad));
    expect(() => release(result, 'g1055-pres-a')).toThrow(BOOM);
    expect(scope).toHaveBeenCalledWith('g1055-pres-a');
  });
});

describe('live disposal commit and reentrancy (PEWORK-1055 review)', () => {
  // Mutant: REPLACE commits even when the registry disposal never started (generation check removed). CLOSE already has this test.
  it('a replacement whose registry disposal throws before starting commits nothing and can be retried', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'g1055-nostart-a', 'A', false);
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });
    expect(() => openPhoto(result, 'g1055-nostart-b', 'B', false)).toThrow(BOOM);
    expect(live(result).documentId).toBe('g1055-nostart-a');
    openPhoto(result, 'g1055-nostart-b', 'B', false);
    expect(live(result).documentId).toBe('g1055-nostart-b');
  });

  const FALSY = [0, '', null, undefined, false] as const;

  // Mutant: `if (disposalFailed) throw disposalError` becomes `if (disposalError) throw disposalError`: a falsy thrown value is lost.
  it.each(FALSY.map((value, index) => [index, value] as const))(
    'REPLACE surfaces falsy thrown value #%i after completing the replacement',
    (index, value) => {
      const result = setup();
      openPhoto(result, `g1055-falsy-r${index}-a`, 'A', false);
      const bad = ownedBitmap();
      bad.close.mockImplementationOnce(() => {
        throw value;
      });
      getAssetRegistry().registerBaseline(`g1055-falsy-r${index}-a`, asBitmap(bad));
      const outcome = attempt(() => openPhoto(result, `g1055-falsy-r${index}-b`, 'B', false));
      expect(outcome.threw).toBe(true);
      expect(outcome.value).toBe(value);
      expect(live(result).documentId).toBe(`g1055-falsy-r${index}-b`);
    }
  );

  it.each(FALSY.map((value, index) => [index, value] as const))(
    'CLOSE_LIVE_DOCUMENT surfaces falsy thrown value #%i after completing the close',
    (index, value) => {
      const result = setup();
      openPhoto(result, `g1055-falsy-c${index}-a`, 'A', false);
      const bad = ownedBitmap();
      bad.close.mockImplementationOnce(() => {
        throw value;
      });
      getAssetRegistry().registerBaseline(`g1055-falsy-c${index}-a`, asBitmap(bad));
      const outcome = attempt(() => close(result));
      expect(outcome.threw).toBe(true);
      expect(outcome.value).toBe(value);
      expect(live(result).documentId).toBe('uninitialized');
    }
  );

  // Mutants: the error is rethrown BEFORE clearTextRasterCache, so a completed transition leaves the cache of the departed document.
  it('REPLACE clears the text raster cache even though it surfaces a disposal error', () => {
    const result = setup();
    openPhoto(result, 'g1055-text-r-a', 'A', false);
    const bad = ownedBitmap();
    bad.close.mockImplementationOnce(() => {
      throw BOOM;
    });
    getAssetRegistry().registerBaseline('g1055-text-r-a', asBitmap(bad));
    vi.mocked(clearTextRasterCache).mockClear();
    expect(() => openPhoto(result, 'g1055-text-r-b', 'B', false)).toThrow(BOOM);
    expect(clearTextRasterCache).toHaveBeenCalledTimes(1);
  });

  it('CLOSE_LIVE_DOCUMENT clears the text raster cache even though it surfaces a disposal error', () => {
    const result = setup();
    openPhoto(result, 'g1055-text-c-a', 'A', false);
    const bad = ownedBitmap();
    bad.close.mockImplementationOnce(() => {
      throw BOOM;
    });
    getAssetRegistry().registerBaseline('g1055-text-c-a', asBitmap(bad));
    vi.mocked(clearTextRasterCache).mockClear();
    expect(() => close(result)).toThrow(BOOM);
    expect(clearTextRasterCache).toHaveBeenCalledTimes(1);
  });

  // Mutants: the reentrancy guard is dropped (whole guard, or never raised during the replacement's disposal). A close callback
  // that parks the document being disposed would leave a tombstoned id that SWITCH_DOCUMENT admits.
  it('refuses a reentrant retaining replacement while the live document is being disposed for a replacement', () => {
    const result = setup();
    openPhoto(result, 'g1055-nest-a', 'A', false);
    const a = leave(result);
    const bad = ownedBitmap();
    bad.close.mockImplementationOnce(() => {
      result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('g1055-nest-c', 'C', true) });
    });
    getAssetRegistry().registerBaseline('g1055-nest-a', asBitmap(bad));
    openPhoto(result, 'g1055-nest-b', 'B', false);
    expect(live(result).documentId).toBe('g1055-nest-b');
    switchTo(result, a);
    expect(live(result).documentId).toBe('g1055-nest-b');
    close(result);
    expect(live(result).documentId).toBe('uninitialized');
  });

  // Mutant: the guard is never raised during CLOSE_LIVE_DOCUMENT's disposal.
  it('refuses a reentrant retaining replacement while the live document is being closed', () => {
    const result = setup();
    openPhoto(result, 'g1055-nestc-a', 'A', false);
    const a = leave(result);
    const bad = ownedBitmap();
    bad.close.mockImplementationOnce(() => {
      result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('g1055-nestc-c', 'C', true) });
    });
    getAssetRegistry().registerBaseline('g1055-nestc-a', asBitmap(bad));
    close(result);
    expect(live(result).documentId).toBe('uninitialized');
    openPhoto(result, 'g1055-nestc-b', 'B', false);
    switchTo(result, a);
    expect(live(result).documentId).toBe('g1055-nestc-b');
  });
});

describe('provider teardown surfaces what it could not release (PEWORK-1055 review)', () => {
  // Mutant: the teardown effect swallows the error (try/catch around the disposals). The landed test only checks which ids were
  // attempted and catches the error itself, so a swallowed failure goes unnoticed.
  it('reports every failing parked document in one AggregateError and still attempts all of them', () => {
    const registry = getAssetRegistry();
    const original = registry.disposeDocument.bind(registry);
    const dispose = vi.spyOn(registry, 'disposeDocument');
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    openPhoto(result, 'g1055-down-a', 'A', false);
    openPhoto(result, 'g1055-down-b', 'B', true);
    openPhoto(result, 'g1055-down-c', 'C', true);
    openPhoto(result, 'g1055-down-d', 'D', true);
    dispose.mockImplementation((id) => {
      if (id === 'g1055-down-a' || id === 'g1055-down-b') throw new Error(`boom ${id}`);
      original(id);
    });
    const outcome = attempt(() => unmount());
    expect(outcome.threw).toBe(true);
    expect(outcome.value).toBeInstanceOf(AggregateError);
    expect((outcome.value as AggregateError).errors.map((error: Error) => error.message).sort()).toEqual([
      'boom g1055-down-a',
      'boom g1055-down-b',
    ]);
    for (const id of ['g1055-down-a', 'g1055-down-b', 'g1055-down-c']) expect(dispose).toHaveBeenCalledWith(id);
  });
});
