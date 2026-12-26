/**
 * PEWORK-1477, an open defect (its comment in the workspace charge module names it an overcount): an overlay backing that
 * was grown on a display ratio change is on the ledger twice once a second photo is counted beside it.
 *
 * Growing an overlay charges its new bytes (the display backing module). Counting the open photo for a second one charges the
 * four display canvases as one entry measured from their own backings, the overlays included, at the size each has then.
 * Neither subtracts the other, so the ledger holds more for the display canvases than the canvases are:
 *
 * - grown first and counted after: the overlays are charged by the growth and again by the count;
 * - counted first and grown after: the count keeps the bytes of the backings the overlays had, and the growth charges the
 *   new ones.
 *
 * It only over-counts, so it can refuse an open that would have fitted and never admits one that does not. The two `it.fails`
 * cases are tripwires: when the charges are made one they start to pass and have to be turned into plain tests.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { applyDisplayBacking, chargedDisplayBytes, disposeDisplayBacking } from '../display-backing.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { observeOutgoingPhoto } from '../outgoing-photo-admission.ts';
import type { PhotoCensusSources } from '../outgoing-photo-census.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';

const BUDGET = 1_000_000;
const size = { width: 3, height: 3 };
const releases: (() => void)[] = [];
let sequence = 0;

afterEach(() => {
  disposeDisplayBacking();
  for (const release of releases.splice(0)) release();
  setExportMemoryPolicy(null);
});

/** One open photo with its four display canvases at ratio 1, the three overlays sized by the same call the editor makes. */
function openPhoto() {
  const ledger = new WorkspaceMemoryLedger(BUDGET);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const documentId = `census-overlap-${++sequence}`;
  const frame = documentFrameFromSize(size);
  const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
  const layers = { base: createMockLayer({ id: 'base', name: 'base', pos: { x: 0, y: 0, ...size } }) };
  act(() => {
    result.current[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `open-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  const store = () => result.current[0];
  const document_ = Object.assign(document.createElement('canvas'), { width: 3, height: 3 });
  store().canvasRef.current = document_;
  store().toolOverlayRef.current = document.createElement('canvas');
  store().rectOverlayRef.current = document.createElement('canvas');
  store().selectionAntsOverlayRef.current = document.createElement('canvas');
  const overlays = [store().toolOverlayRef, store().rectOverlayRef, store().selectionAntsOverlayRef];
  applyDisplayBacking(overlays, size.width, size.height, 1);
  const registry = getAssetRegistry();
  releases.push(() => registry.disposeDocument(documentId));
  const sources = {
    get store() {
      return store();
    },
    registry,
    openDocumentIds: () => [documentId],
  } as unknown as PhotoCensusSources;
  const count = () => {
    const observed = observeOutgoingPhoto({
      sources,
      documentId,
      generation: registry.getDocumentGeneration(documentId),
      documentRevision: store().getCurrentState().documentRevision,
    });
    if (!observed.ok) throw new Error(`${observed.reason}: ${observed.detail}`);
    const charged = observed.charge(ledger);
    if (!charged.ok) throw new Error(`${charged.reason}: ${charged.detail}`);
    releases.push(() => {
      charged.rollback();
      charged.releasePhoto();
    });
    return charged;
  };
  const canvasBytes = () =>
    [document_, ...overlays.map((overlay) => overlay.current!)].reduce(
      (sum, canvas) => sum + canvas.width * canvas.height * 4,
      0
    );
  /** What the ledger holds for the display canvases: everything it holds but the photo's own rasters and strings. */
  const heldForDisplay = (charged: { bytes: { photo: number } }) => ledger.snapshot().liveBytes - charged.bytes.photo;
  return { ledger, overlays, count, canvasBytes, heldForDisplay };
}

describe('the display canvases of a photo counted for a second one, after an overlay grew', () => {
  it.fails('are not charged for more than the canvases are when the growth came first', () => {
    const { overlays, count, canvasBytes, heldForDisplay } = openPhoto();
    applyDisplayBacking(overlays, size.width, size.height, 1.5);
    expect(chargedDisplayBytes()).toBe(3 * 100);
    const charged = count();
    expect(heldForDisplay(charged)).toBeLessThanOrEqual(canvasBytes());
  });

  it.fails('are not charged for more than the canvases are when the count came first', () => {
    const { overlays, count, canvasBytes, heldForDisplay } = openPhoto();
    const charged = count();
    applyDisplayBacking(overlays, size.width, size.height, 1.5);
    expect(chargedDisplayBytes()).toBe(3 * 100);
    expect(heldForDisplay(charged)).toBeLessThanOrEqual(canvasBytes());
  });

  it('are charged for what they are when no overlay grew', () => {
    const { count, canvasBytes, heldForDisplay } = openPhoto();
    const charged = count();
    expect(chargedDisplayBytes()).toBe(0);
    expect(heldForDisplay(charged)).toBe(canvasBytes());
  });
});
