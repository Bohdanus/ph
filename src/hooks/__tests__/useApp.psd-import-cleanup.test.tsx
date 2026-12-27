// What a layered import that fails or is declined BEFORE publication must still give back (PEWORK-1428, PEWORK-1490): every raster it
// made, attempted once each whatever else refuses, never the file's own bitmaps, and the import's own error stays the outcome.
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import { useApp } from '../useApp.ts';

const harness = vi.hoisted(() => ({
  state: { documentId: 'previous-document' },
  dispatch: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      ...harness.state,
      canvasRef: { current: null },
      toolOverlayRef: { current: null },
      rectOverlayRef: { current: null },
      currentArgs: { current: {} },
      toolName: 'reposition',
      activeSelectionId: null,
      selections: [],
      selectionCleared: null,
      clearPreviewLayers: vi.fn(),
      getCurrentState: () => harness.state,
      adoptLayerBitmaps: vi.fn(),
      isStoreMounted: () => true,
      isWorkspaceShell: () => false,
    },
    harness.dispatch,
  ],
}));

vi.mock('../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ createBlankLayer: vi.fn(), createLayerFromBitmap: vi.fn(), commitDirtyTool: vi.fn() }),
}));

vi.mock('../../util/document-surfaces.ts', () => ({
  prepareDocumentSurfaces: () => ({ cancel: harness.cancel }),
}));

const size = { width: 20, height: 10 };

function mutableDocument(source: unknown): PsdDocument {
  const pos = { x: 0, y: 0, ...size };
  const layer = {
    id: 'top',
    name: 'top',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap: source as ImageBitmap, pos, isBedrock: false },
  } as Layer;
  return { size, warnings: [], layers: { top: layer } };
}

function importWith(owned: { close: ReturnType<typeof vi.fn> }) {
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => owned)
  );
  const source = { ...size } as unknown as HTMLCanvasElement;
  const { setImageFromUpload } = renderHook(() => useApp()).result.current;
  return setImageFromUpload({ fileName: 'refused.psd', document: mutableDocument(source) });
}

describe('a layered import refused before publication releases its rasters whatever the staged-surface cancel does', () => {
  const dispatchFailure = new Error('the store refused the replacement');

  beforeEach(() => {
    harness.state.documentId = 'previous-document';
    harness.cancel.mockReset();
    harness.dispatch.mockReset();
    harness.dispatch.mockImplementation(() => {
      throw dispatchFailure;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('control: with a quiet cancel the import rejects with its own error and closes its raster once', async () => {
    const owned = { ...size, close: vi.fn() };

    await expect(importWith(owned)).rejects.toBe(dispatchFailure);

    expect(harness.cancel).toHaveBeenCalledTimes(1);
    expect(owned.close).toHaveBeenCalledTimes(1);
  });

  it('a cancel that throws neither strands the rasters nor replaces the import error', async () => {
    harness.cancel.mockImplementation(() => {
      throw new Error('cancel refused');
    });
    const owned = { ...size, close: vi.fn() };
    const outcome = await importWith(owned).then(
      () => 'resolved' as const,
      (reason: unknown) => reason
    );

    expect(owned.close).toHaveBeenCalledTimes(1);
    expect(outcome).toBe(dispatchFailure);
  });
});

describe('a layered import whose approval cannot be renewed', () => {
  beforeEach(() => {
    harness.state.documentId = 'previous-document';
    harness.cancel.mockReset();
    harness.dispatch.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Two mutable sources, which the import converts and owns, and one bitmap of the file's own. */
  function threeLayers() {
    const made = [
      { ...size, close: vi.fn() },
      { ...size, close: vi.fn() },
    ];
    let next = 0;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => made[next++])
    );
    const borrowed = { ...size, close: vi.fn() };
    const one = (source: unknown, id: string) => ({ ...mutableDocument(source).layers.top!, id });
    const document: PsdDocument = {
      size,
      warnings: [],
      layers: { a: one({ ...size }, 'a'), b: one({ ...size }, 'b'), c: one(borrowed, 'c') },
    };
    return { made, borrowed, document };
  }

  const failure = new Error('the question could not be asked');
  const never = () => false;

  it.each([
    ['a renewal that rejects', { isCurrent: never, renew: () => Promise.reject(failure) }],
    [
      'a first check that throws',
      {
        isCurrent: () => {
          throw failure;
        },
        renew: async () => true,
      },
    ],
    [
      'a check that throws after a renewal',
      (() => {
        let asked = 0;
        return {
          isCurrent: () => {
            if (asked++ > 0) throw failure;
            return false;
          },
          renew: async () => true,
        };
      })(),
    ],
  ])('after %s, closes both made rasters once, even when the first close throws', async (_label, approval) => {
    const { made, borrowed, document } = threeLayers();
    made[0]!.close.mockImplementationOnce(() => {
      throw new Error('close refused');
    });
    const { setImageFromUpload } = renderHook(() => useApp()).result.current;

    await expect(setImageFromUpload({ fileName: 'x.psd', document }, { approval })).rejects.toBe(failure);

    expect(made.map((raster) => raster.close.mock.calls.length)).toEqual([1, 1]);
    expect(borrowed.close).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it('after a declined renewal, answers false and closes both made rasters only', async () => {
    const { made, borrowed, document } = threeLayers();
    const { setImageFromUpload } = renderHook(() => useApp()).result.current;

    const opened = await setImageFromUpload(
      { fileName: 'x.psd', document },
      { approval: { isCurrent: never, renew: async () => false } }
    );

    expect(opened).toBe(false);
    expect(made.map((raster) => raster.close.mock.calls.length)).toEqual([1, 1]);
    expect(borrowed.close).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
  });
});
