import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createMaterializationKey } from '../materialization.ts';
import type { RasterSelectionMask } from '../general-types.ts';
import { createSelectionRasterOutlineCanvas } from '../../hooks/useSelectionAnts.ts';
import { decodeRasterSelectionMask, encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { dodgeBurnLinear } from '../../util/scene-linear-tonal.ts';
import { getFft1dPlan } from '../../util/fft2d.ts';
import {
  prepareDocumentSurfaces,
  registerDocumentSurface,
  resetUnfreedDocumentSurfacesForTests,
} from '../../util/document-surfaces.ts';
import { getWebGL2FilterRunner, resetWebGL2FilterRunnerForTests } from '../../filters/webgl2-filter-runner.ts';
import { clearPrecomputedFilterResult, offerPrecomputedFilterResult } from '../../filters/precomputed-filter-result.ts';

/**
 * PEWORK-577 slice 1: memory held by module-level caches, which no document state names. The caches cannot all be emptied,
 * so these tests only add to them and the last one, which leaves a cache that refuses everything after it, stays last.
 */
function open() {
  const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
  const size = { width: 80, height: 60 };
  act(() => {
    result.current[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'caches',
        history: [],
        updates: { layers: {}, totalSize: size, documentFrame: documentFrameFromSize(size), hasImage: true },
      },
    });
  });
  const sources: PhotoCensusSources = {
    get store() {
      return result.current[0];
    },
    registry: getAssetRegistry(),
    openDocumentIds: () => ['caches'],
  };
  return sources;
}

function census(sources: PhotoCensusSources) {
  const result = takeOutgoingPhotoCensus(sources);
  if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
  return result;
}

const reason = (sources: PhotoCensusSources) => {
  const result = takeOutgoingPhotoCensus(sources);
  return result.ok ? 'ok' : result.reason;
};

function mask(width: number, height: number): RasterSelectionMask {
  return encodeRasterSelectionMask(new Uint8Array(width * height).fill(1), width, height, {
    x: 0,
    y: 0,
    width,
    height,
  })!;
}

/** Runs `change` while the walk is under way, after the caches have been walked. */
function changedDuringWalk(sources: PhotoCensusSources, change: () => void) {
  sources.store.currentArgsForCommit.current = new Proxy(
    {},
    {
      ownKeys: () => {
        change();
        return [];
      },
    }
  ) as never;
  return reason(sources);
}

afterEach(() => {
  clearPrecomputedFilterResult();
  resetWebGL2FilterRunnerForTests();
  vi.unstubAllGlobals();
});

describe('module caches', () => {
  it('counts the decoded selection masks as workspace memory', () => {
    const sources = open();
    const before = census(sources).totals.workspace.cpu;
    const selected = mask(64, 40);
    decodeRasterSelectionMask(selected);

    const after = census(sources);
    expect(after.totals.workspace.cpu - before).toBe(320 + 2 * selected.data.length);
    expect(after.holdings).toContainEqual(expect.objectContaining({ bytes: 320, owner: 'workspace' }));
  });

  it('counts the selection outline canvases, which outlive the selection', () => {
    const sources = open();
    const outline = createSelectionRasterOutlineCanvas(mask(30, 20))!;

    expect(census(sources).holdings).toContainEqual({
      identity: outline.canvas,
      bytes: 32 * 22 * 4,
      byteClass: 'gpu-or-display',
      owner: 'workspace',
    });
  });

  it('counts the dodge and burn tables', () => {
    const sources = open();
    const before = census(sources).totals.workspace.cpu;
    dodgeBurnLinear({ r: 0.5, g: 0.5, b: 0.5 }, { tool: 'dodge', range: 'midtones', exposureEV: 1, weight: 1 });

    expect(census(sources).totals.workspace.cpu - before).toBeGreaterThanOrEqual(1024 * 8);
  });

  it('refuses a filter result waiting to be committed', () => {
    const sources = open();
    offerPrecomputedFilterResult({
      algorithm: {} as never,
      params: {},
      input: { data: new Uint8ClampedArray(4), width: 1, height: 1 },
      output: new Uint8ClampedArray(4),
    });
    expect(reason(sources)).toBe('pending-work');
    clearPrecomputedFilterResult();
    expect(reason(sources)).toBe('ok');
  });

  it('refuses canvases staged for publication', () => {
    const sources = open();
    const canvas = document.createElement('canvas');
    sources.store.canvasRef.current = canvas;
    const unregister = registerDocumentSurface(sources.store.canvasRef, {
      replace: () => undefined,
      current: () => canvas,
    });
    const staged = prepareDocumentSurfaces([sources.store.canvasRef], 'next', 10, 10, 1);
    expect(reason(sources)).toBe('pending-work');
    staged.cancel();
    expect(reason(sources)).toBe('ok');
    unregister();
  });

  // Before the cases below, which leave memory owed for good: the page then admits no new outline.
  it('notices a cache that changes during the walk', () => {
    const sources = open();
    let exposure = 0.25;
    const changes = [
      () => decodeRasterSelectionMask(mask(17, 9)),
      () => createSelectionRasterOutlineCanvas(mask(19, 7)),
      () =>
        dodgeBurnLinear(
          { r: 0.5, g: 0.5, b: 0.5 },
          { tool: 'burn', range: 'shadows', exposureEV: (exposure += 0.125), weight: 1 }
        ),
    ];
    for (const change of changes) expect(changedDuringWalk(sources, change)).toBe('changed');
  });

  it.each(['a cancelled publication', 'a failed preparation'])(
    'refuses for good once %s leaves a canvas that may not be freed',
    (how) => {
      const sources = open();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const canvas = document.createElement('canvas');
      sources.store.canvasRef.current = canvas;
      const unregister = registerDocumentSurface(sources.store.canvasRef, {
        replace: () => undefined,
        current: () => canvas,
      });
      const create = document.createElement.bind(document);
      const spy = vi.spyOn(document, 'createElement').mockImplementationOnce((tag: string) => {
        const staged = create(tag) as HTMLCanvasElement;
        Object.defineProperty(staged, 'width', { get: () => 10, set: () => undefined });
        return staged;
      });
      // A second ref with no registered owner fails the preparation after the first canvas is staged.
      const unowned = { current: create('canvas') };

      if (how === 'a failed preparation') {
        expect(() => prepareDocumentSurfaces([sources.store.canvasRef, unowned], 'next', 10, 10, 1)).toThrow();
      } else {
        prepareDocumentSurfaces([sources.store.canvasRef], 'next', 10, 10, 1).cancel();
      }

      expect(reason(sources)).toBe('release-failure');
      spy.mockRestore();
      errors.mockRestore();
      unregister();
      resetUnfreedDocumentSurfacesForTests();
    }
  );

  /** Enough of WebGL2 for one fragment pass. `onReadback` runs while the run's textures are still allocated. */
  function fakeGl(onReadback: () => void = () => undefined) {
    const constants: Record<string, number> = { NO_ERROR: 0 };
    const gl = new Proxy(
      {
        isContextLost: () => false,
        getError: () => 0,
        getParameter: () => 16384,
        checkFramebufferStatus: () => 1,
        readPixels: onReadback,
      } as Record<string, unknown>,
      {
        get: (target, key: string) =>
          target[key] ?? (/^[A-Z0-9_]+$/.test(key) ? (constants[key] ?? 1) : () => ({ key })),
      }
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(kind: string) {
          return kind === 'webgl2' ? gl : null;
        }
      }
    );
  }

  it('admits a GPU runner that was only probed, and refuses one holding the textures of a run', () => {
    const sources = open();
    let during = 'not run';
    fakeGl(() => (during = reason(sources)));
    const runner = getWebGL2FilterRunner()!;
    expect(reason(sources)).toBe('ok');

    runner.runFragment(new Uint8ClampedArray(4), 1, 1, 'test');

    expect(during).toBe('gpu-runner');
    expect(reason(sources)).toBe('ok');
  });

  it('counts the text of the registry cache keys, for the photo and for the workspace', async () => {
    const sources = open();
    const registry = getAssetRegistry();
    // Any backing with sides will do: what is measured is the key text.
    const produce = () => ({ width: 1, height: 1 }) as never;
    const before = census(sources).totals;
    const leases = [
      await registry.materialize({ key: 'p'.repeat(1_000_000), documentId: 'caches', producer: produce }),
      await registry.materialize({ key: 'w'.repeat(1_000_000), producer: produce }),
    ];

    // The key and the composed cache key are separate strings.
    const after = census(sources).totals;
    expect(after.photo.cpu - before.photo.cpu).toBeGreaterThanOrEqual(4_000_000);
    expect(after.workspace.cpu - before.workspace.cpu).toBeGreaterThanOrEqual(4_000_000);
    for (const lease of leases) lease.release();
    registry.clearMaterializations();
  });

  it('counts the nested materialization keys it keeps', () => {
    const sources = open();
    const before = census(sources).totals.workspace.cpu;
    const layer = (color: string) => ({
      snapshot: { source: { kind: 'blank', color }, pos: { x: 0, y: 0, width: 1, height: 1 } },
      operations: [],
    });
    createMaterializationKey(
      { ...layer('a'), clippedFrom: { layer: layer('n'.repeat(100_000)), frame: {} } } as never,
      { documentId: 'caches', assetRegistry: getAssetRegistry() } as never
    );

    expect(census(sources).totals.workspace.cpu - before).toBeGreaterThanOrEqual(200_000);
  });

  it('refuses once an FFT plan is cached, whose arrays it cannot reach', () => {
    const sources = open();
    expect(reason(sources)).toBe('ok');
    getFft1dPlan(16);
    expect(reason(sources)).toBe('filter-plans');
  });
});
