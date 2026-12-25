// Goes in src/hooks/__tests__/useApp.psd-import-cleanup.open-defect.test.tsx (a new test file under src/: no registration needed).
//
// OPEN DEFECT (independent review of PEWORK-1428): the `it.fails` test is a tripwire that states the required behaviour and fails today;
// when the pre-publication catch of `setImageFromUpload` attempts the raster closes whatever the staged-surface cancel does, flip it to `it`.
//
// The catch that runs when a layered import fails BEFORE its document was published calls `surfaces.cancel()` and only then
// `closeOwnedRasters(...)`. If `cancel` throws, the closes are never attempted (every owned raster of the abandoned import stays open) and the
// cancel failure replaces the import's own error. The real `cancel` of `prepareDocumentSurfaces` has no throwing path today (it only
// clears two WeakMaps and swallows a failed canvas reset), so this is a hardening gap, not a reproduced loss; PEWORK-1428 recorded the same
// ordering as an open residual. The control test shows the harness itself reports the dispatch error and closes the raster when `cancel` is quiet.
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

  it.fails('a cancel that throws neither strands the rasters nor replaces the import error', async () => {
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
