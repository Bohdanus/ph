import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { admitAppendCopy, type AppendCharge } from '../append-admission.ts';
import { createOpenPhysicalScope, pageView, type HeavyRelease } from '../open-physical-scope.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { FileImageParams } from '../tool-types.ts';
import type { Layer } from '../layer-types.ts';

type DrawLayersToCanvas = (canvas: HTMLCanvasElement, layers: readonly Layer[], frame: unknown) => boolean;
const drawLayersToCanvas = vi.hoisted(() => vi.fn<DrawLayersToCanvas>(() => true));
/** A callback of the append, run at the Filter Gallery draft discard that precedes the dirty-tool flush. */
const atDraftDiscard = vi.hoisted(() => ({ run: null as null | (() => void), calls: 0 }));
vi.mock('../../hooks/filter-gallery-draft.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/filter-gallery-draft.ts')>();
  return {
    ...actual,
    discardFilterGalleryDraftsBeforeLayerCommand: () => {
      atDraftDiscard.calls += 1;
      atDraftDiscard.run?.();
      return actual.discardFilterGalleryDraftsBeforeLayerCommand();
    },
  };
});
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

/**
 * The input of an append is read once (PEWORK-1664): the caller's params may be a live object, and the bitmap its backing was
 * proven for must be the bitmap that is materialized and published, whatever a callback in between does to the params.
 */
const size = { width: 4, height: 3 };
type Raster = ImageBitmap & { close: ReturnType<typeof vi.fn> };
const raster = () => ({ ...size, close: vi.fn() }) as unknown as Raster;

function mount() {
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers() };
    },
    { wrapper: StoreProvider }
  );
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers: {},
        activeLayerId: null,
        totalSize: { width: 200, height: 100 },
        documentFrame: documentFrameFromSize({ width: 200, height: 100 }),
        hasImage: true,
      },
    });
  });
  return result;
}

function paramsFor(bitmap: () => ImageBitmap): FileImageParams {
  // `bitmap` is a getter so each read is observable and can answer differently.
  return {
    get bitmap() {
      return bitmap();
    },
    name: 'Pasted',
    pos: { x: 0, y: 0, ...size },
  } as FileImageParams;
}

const holds = (layers: Record<string, Layer>, bitmap: ImageBitmap) =>
  Object.values(layers).some(
    (layer) => layer.bitmap === bitmap || (layer.source as { bitmap?: unknown } | undefined)?.bitmap === bitmap
  );

describe.each([true, false])('an append publishes the bitmap its backing was proven for, qualified=%s', (qualified) => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    atDraftDiscard.run = null;
    atDraftDiscard.calls = 0;
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    setExportMemoryPolicy(null);
  });

  /** An operation that decoded `exact` under its own charge, as a system Paste does before it appends. */
  function decoded(exact: ImageBitmap) {
    setExportMemoryPolicy(
      qualified ? { ledger: new WorkspaceMemoryLedger(1000), canvasCopies: 1, encoderCopies: 0, qualified: true } : null
    );
    const owner = pageView().holdHeavy('Paste') as HeavyRelease;
    const admitted = admitAppendCopy(size, owner);
    if (!admitted.ok) throw new Error('append not admitted');
    admitted.charge.start();
    const release = admitted.charge.keep(exact);
    if (!release) throw new Error('backing not kept');
    cleanups.push(() => {
      release();
      admitted.charge.abandon();
      owner();
    });
    return { owner, charge: admitted.charge as AppendCharge };
  }

  async function append(
    result: ReturnType<typeof mount>,
    params: FileImageParams,
    owner: HeavyRelease,
    charge: AppendCharge,
    extra: {
      resolvePos?: Parameters<ReturnType<typeof useLayers>['createLayerFromBitmap']>[3];
      approval?: Parameters<ReturnType<typeof useLayers>['createLayerFromBitmap']>[4];
    } = {}
  ) {
    let published = false;
    await act(async () => {
      published = await result.current.layers.createLayerFromBitmap(
        params,
        false,
        undefined,
        extra.resolvePos,
        extra.approval,
        undefined,
        () => charge.transfer(),
        undefined,
        undefined,
        owner,
        charge
      );
    });
    return published;
  }

  it('publishes the exact backed bitmap when the params stay put', async () => {
    const result = mount();
    const exact = raster();
    const { owner, charge } = decoded(exact);
    expect(
      await append(
        result,
        paramsFor(() => exact),
        owner,
        charge
      )
    ).toBe(true);
    expect(holds(result.current.store.layers, exact)).toBe(true);
    expect(exact.close).not.toHaveBeenCalled();
  });

  it('publishes the bitmap it read once, not one the params answer with later', async () => {
    const result = mount();
    const exact = raster();
    const foreign = raster();
    const { owner, charge } = decoded(exact);
    let reads = 0;
    const params = paramsFor(() => (++reads === 1 ? exact : foreign));
    expect(await append(result, params, owner, charge)).toBe(true);
    // The params were asked for their bitmap exactly once: the spread that records the rest of them leaves it out.
    expect(reads).toBe(1);
    // Proven for `exact`, so it is `exact` that is published; the foreign bitmap is not materialized, adopted or closed.
    expect(holds(result.current.store.layers, exact)).toBe(true);
    expect(holds(result.current.store.layers, foreign)).toBe(false);
    expect(foreign.close).not.toHaveBeenCalled();
    expect(exact.close).not.toHaveBeenCalled();
  });

  it('refuses a bitmap its charge never confirmed, under the right operation, and leaves it open', async () => {
    const result = mount();
    const exact = raster();
    const other = raster();
    const { owner, charge } = decoded(exact);
    expect(
      await append(
        result,
        paramsFor(() => other),
        owner,
        charge
      )
    ).toBe(false);
    expect(Object.keys(result.current.store.layers)).toEqual([]);
    expect(other.close).not.toHaveBeenCalled();
    expect(exact.close).not.toHaveBeenCalled();
  });

  it('asks the proof again after the dirty-tool flush: a charge spent there publishes nothing and leaves the bitmap open', async () => {
    const result = mount();
    const exact = raster();
    const { owner, charge } = decoded(exact);
    // The callback runs between the first claim and the raster step, where only the proof can notice that the charge is gone. A
    // later check would refuse as well, so what tells the early refusal apart is that nothing after it is asked: the approval's
    // renewal, which comes after the raster step, is never reached.
    atDraftDiscard.run = () => charge.transfer();
    const renew = vi.fn(async () => false);
    const approval = { isCurrent: () => false, renew } as unknown as NonNullable<
      Parameters<ReturnType<typeof useLayers>['createLayerFromBitmap']>[4]
    >;
    expect(
      await append(
        result,
        paramsFor(() => exact),
        owner,
        charge,
        { approval }
      )
    ).toBe(false);
    expect(atDraftDiscard.calls).toBeGreaterThan(0);
    expect(renew).not.toHaveBeenCalled();
    expect(Object.keys(result.current.store.layers)).toEqual([]);
    expect(exact.close).not.toHaveBeenCalled();
  });

  it('asks the proof again just before publication: a charge spent in the position callback publishes nothing', async () => {
    const result = mount();
    const exact = raster();
    const { owner, charge } = decoded(exact);
    let resolved = 0;
    const resolvePos = () => {
      resolved += 1;
      charge.transfer();
      return { x: 0, y: 0, ...size };
    };
    expect(
      await append(
        result,
        paramsFor(() => exact),
        owner,
        charge,
        { resolvePos }
      )
    ).toBe(false);
    expect(resolved).toBe(1);
    expect(Object.keys(result.current.store.layers)).toEqual([]);
    expect(exact.close).not.toHaveBeenCalled();
  });

  it('publishes nothing for a charge carried under another scope’s owner', async () => {
    const result = mount();
    const exact = raster();
    const { charge } = decoded(exact);
    const elsewhere = createOpenPhysicalScope().holdHeavy('elsewhere') as HeavyRelease;
    cleanups.push(elsewhere);
    expect(
      await append(
        result,
        paramsFor(() => exact),
        elsewhere,
        charge
      )
    ).toBe(false);
    expect(Object.keys(result.current.store.layers)).toEqual([]);
    expect(exact.close).not.toHaveBeenCalled();
  });
});
