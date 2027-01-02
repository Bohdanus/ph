/**
 * PEWORK-2419 witness: once a selection is committed, and with nothing pending, the census refuses the open
 * photo, so a second photo cannot be added.
 *
 * Real Store, the real `commitSelection` and `clearSelections` writers and the real census. No canvas is
 * painted and no second photo is decoded: this is the refusal and what an admitted census would have to
 * count, not native memory. The Add Photo feature is off by default.
 *
 * `it.fails` states the behaviour wanted, and starts failing as expected once the census admits a settled
 * selection and counts what it holds.
 */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createSelectionRasterOutlineCanvas } from '../../hooks/useSelectionAnts.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Selection } from '../general-types.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useSelectionHistory } from '../useSelectionHistory.ts';

const SIZE = { width: 80, height: 60 };

// Not symmetric, so a mirrored or shifted copy would read differently.
const pixels = new Uint8Array(30 * 20).map((_, index) => ((index % 30) + Math.floor(index / 30) * 2 < 32 ? 1 : 0));
const rasterMask = encodeRasterSelectionMask(pixels, 30, 20, { x: 0, y: 0, width: 30, height: 20 })!;

const rectangle = {
  id: 'rectangle',
  isActive: true,
  geometry: 'polygon',
  sourceTool: 'rectangular-selection',
  pos: { x: 5, y: 6, width: 20, height: 10 },
  // One closed path.
  points: [
    [
      { x: 5, y: 6 },
      { x: 25, y: 6 },
      { x: 25, y: 16 },
      { x: 5, y: 16 },
    ],
  ],
} as Selection;

const packed = {
  ...rectangle,
  id: 'packed',
  sourceTool: 'magic-wand',
  pos: { x: 0, y: 0, width: 30, height: 20 },
  points: [],
  rasterMask,
} as Selection;

function openPhoto() {
  const { result } = renderHook(() => ({ store: useStore(), selection: useSelectionHistory() }), {
    wrapper: StoreProvider,
  });
  act(() => {
    result.current.store[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'selected',
        history: [],
        updates: { layers: {}, totalSize: SIZE, documentFrame: documentFrameFromSize(SIZE), hasImage: true },
      },
    });
  });
  const sources: PhotoCensusSources = {
    get store() {
      return result.current.store[0];
    },
    registry: getAssetRegistry(),
    openDocumentIds: () => ['selected'],
  };
  const commit = (selection: Selection) => {
    let committed = false;
    act(() => {
      committed = result.current.selection.commitSelection(selection, 'create');
    });
    return committed;
  };
  const clear = () => act(() => void result.current.selection.clearSelections());
  return { sources, commit, clear };
}

const census = (sources: PhotoCensusSources) => takeOutgoingPhotoCensus(sources);

describe('the census and a committed selection', () => {
  it('control: the photo is admitted before any selection', () => {
    expect(census(openPhoto().sources)).toMatchObject({ ok: true });
  });

  it.each([
    ['a rectangle', rectangle],
    ['a packed mask', packed],
  ])('refuses %s that is committed, with no draft left', (_, selection) => {
    const photo = openPhoto();

    expect(photo.commit(selection)).toBe(true);

    const state = photo.sources.store.getCurrentState();
    expect(state.activeSelectionId).toBe(selection.id);
    expect(state.selectionDraft.status).toBe('idle');
    expect(state.history.length).toBeGreaterThan(0);
    expect(census(photo.sources)).toEqual({ ok: false, reason: 'selection', detail: 'committed' });
  });

  it('control: clearing the selection admits the photo again, and counts the mask its History still holds', () => {
    const photo = openPhoto();
    const before = census(photo.sources);
    photo.commit(packed);
    photo.clear();

    const after = census(photo.sources);

    if (!before.ok || !after.ok) throw new Error('the census refused');
    const text = (result: typeof before) => result.stringBytes.workspace + result.stringBytes.photo;
    expect(text(after)).toBeGreaterThanOrEqual(text(before) + 2 * rasterMask.data.length);
  });

  it.fails('admits a settled selection and counts its outline', () => {
    const photo = openPhoto();
    photo.commit(packed);
    const outline = createSelectionRasterOutlineCanvas(rasterMask)!;

    const result = census(photo.sources);

    expect(result.ok && result.holdings.some((holding) => holding.identity === outline.canvas)).toBe(true);
  });
});
