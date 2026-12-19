// Reviewer tests for PEWORK-620 per-document view transform helpers (561fd2143). Every test passes at HEAD (8e48be410).
// Goes at src/contexts/__tests__/view-state.documents.test.ts.
// No wall clock, no `any`, no enums, no parameter properties.
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_VIEW_STATE,
  resetViewTransformPreservingPreferences,
  viewStateForDocument,
  viewTransformOf,
  zoomAroundViewportPoint,
  type ViewState,
  type ViewTransform,
} from '../view-state.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The pre-PEWORK-620 body of resetViewTransformPreservingPreferences, kept as the differential reference. */
function legacyReset(current: ViewState): ViewState {
  return {
    ...DEFAULT_VIEW_STATE,
    scrubbyZoomEnabled: current.scrubbyZoomEnabled ?? DEFAULT_VIEW_STATE.scrubbyZoomEnabled,
    showPixelGrid: current.showPixelGrid ?? DEFAULT_VIEW_STATE.showPixelGrid,
  };
}

const center = { x: 400, y: 300 };

describe('per-document view transform helpers: two documents with independent zoom and pan', () => {
  it('A, then B, then A: each document gets its own transform back, preferences stay workspace-wide', () => {
    const stash = new Map<string, ViewTransform>();
    let live: ViewState = { ...DEFAULT_VIEW_STATE };

    const leave = (id: string) => stash.set(id, viewTransformOf(live));
    const enter = (id: string) => {
      live = viewStateForDocument(live, stash.get(id));
    };

    // Document A: zoom 4x around a point, pan by hand, rotate.
    live = zoomAroundViewportPoint(live, 4, { x: 100, y: 80 }, center);
    live = { ...live, panX: live.panX + 15, rotation: 30, fitToScreen: false };
    const aTransform = viewTransformOf(live);
    expect(aTransform.zoom).toBe(4);
    leave('A');

    // Document B has never been seen: it starts at the default transform. The user turns the pixel grid off in B.
    enter('B');
    expect(viewTransformOf(live)).toEqual(viewTransformOf(DEFAULT_VIEW_STATE));
    live = { ...live, showPixelGrid: false, scrubbyZoomEnabled: false };
    live = zoomAroundViewportPoint(live, 0.25, { x: 300, y: 200 }, center);
    live = { ...live, panY: live.panY - 40, minimumZoomOverride: 0.05 };
    const bTransform = viewTransformOf(live);
    expect(bTransform.zoom).toBe(0.25);
    leave('B');

    // Back to A: A's exact transform, B's preferences, and none of B's minimum zoom override.
    enter('A');
    expect(viewTransformOf(live)).toEqual(aTransform);
    expect(live.showPixelGrid).toBe(false);
    expect(live.scrubbyZoomEnabled).toBe(false);
    expect('minimumZoomOverride' in live).toBe(false);

    // And B again: B's own transform including its override.
    enter('B');
    expect(viewTransformOf(live)).toEqual(bTransform);
    expect(live.minimumZoomOverride).toBe(0.05);
    // A's stash was not touched by anything done in B.
    expect(stash.get('A')).toEqual(aTransform);
  });

  it('seeded random interleaving of three documents agrees with an independent model', () => {
    const rng = mulberry32(0x620);
    const ids = ['A', 'B', 'C'] as const;
    const stash = new Map<string, ViewTransform>();
    const model = new Map<string, { zoom: number; panX: number; panY: number; rotation: number; override?: number }>();
    let live: ViewState = { ...DEFAULT_VIEW_STATE };
    let showGrid = true;
    let active: (typeof ids)[number] = 'A';
    model.set('A', { zoom: 1, panX: 0, panY: 0, rotation: 0 });

    for (let step = 0; step < 4000; step += 1) {
      const r = rng();
      if (r < 0.4) {
        // edit the active document
        const m = model.get(active)!;
        const zoom = [0.5, 1, 2, 4, 8][Math.floor(rng() * 5)];
        const panX = Math.floor(rng() * 200) - 100;
        const panY = Math.floor(rng() * 200) - 100;
        const rotation = Math.floor(rng() * 4) * 90;
        const override = rng() < 0.3 ? [0.01, 0.05][Math.floor(rng() * 2)] : undefined;
        live = { ...live, zoom, panX, panY, rotation, fitToScreen: false };
        if (override === undefined) delete live.minimumZoomOverride;
        else live.minimumZoomOverride = override;
        m.zoom = zoom;
        m.panX = panX;
        m.panY = panY;
        m.rotation = rotation;
        if (override === undefined) delete m.override;
        else m.override = override;
      } else if (r < 0.5) {
        showGrid = !showGrid;
        live = { ...live, showPixelGrid: showGrid };
      } else {
        const next = ids[Math.floor(rng() * ids.length)];
        if (next === active) continue;
        stash.set(active, viewTransformOf(live));
        active = next;
        live = viewStateForDocument(live, stash.get(next));
        if (!model.has(next)) model.set(next, { zoom: 1, panX: 0, panY: 0, rotation: 0 });
      }
      const m = model.get(active)!;
      expect({ zoom: live.zoom, panX: live.panX, panY: live.panY, rotation: live.rotation }, `step ${step}`).toEqual({
        zoom: m.zoom,
        panX: m.panX,
        panY: m.panY,
        rotation: m.rotation,
      });
      expect(live.minimumZoomOverride, `step ${step} override`).toBe(m.override);
      expect(live.showPixelGrid, `step ${step} grid`).toBe(showGrid);
    }
  });

  it('is pure: frozen inputs are accepted, outputs are fresh objects, nothing is shared with the default', () => {
    const stored: ViewTransform = Object.freeze({
      panX: 3,
      panY: 4,
      zoom: 2,
      fitScaleCompensation: 0.5,
      rotation: 90,
      fitToScreen: false,
      minimumZoomOverride: 0.02,
    });
    const current: ViewState = Object.freeze({ ...DEFAULT_VIEW_STATE, showPixelGrid: false });
    const before = JSON.stringify([stored, current, DEFAULT_VIEW_STATE]);

    const a = viewStateForDocument(current, stored);
    const b = viewStateForDocument(current, stored);
    const fresh = viewStateForDocument(current, undefined);
    const copy = viewTransformOf(a);

    expect(a).not.toBe(b);
    expect(a).toEqual(b);
    expect(fresh).not.toBe(DEFAULT_VIEW_STATE);
    expect(copy).not.toBe(a);
    // Writing to every output leaves the inputs and the shared default untouched.
    a.panX = 999;
    fresh.panX = 999;
    fresh.zoom = 999;
    copy.zoom = 999;
    expect(JSON.stringify([stored, current, DEFAULT_VIEW_STATE])).toBe(before);
    expect(viewStateForDocument(current, undefined).panX).toBe(0);
  });

  it('takes ONLY transform keys from the stored value: a full view state passed as `stored` cannot override preferences', () => {
    const fullState: ViewState = { ...DEFAULT_VIEW_STATE, zoom: 3, showPixelGrid: false, scrubbyZoomEnabled: false };
    const current: ViewState = { ...DEFAULT_VIEW_STATE, showPixelGrid: true, scrubbyZoomEnabled: true };
    const next = viewStateForDocument(current, fullState);
    expect(next.zoom).toBe(3);
    expect(next.showPixelGrid).toBe(true);
    expect(next.scrubbyZoomEnabled).toBe(true);
    expect(Object.keys(next).sort()).toEqual(
      [
        'fitScaleCompensation',
        'fitToScreen',
        'panX',
        'panY',
        'rotation',
        'scrubbyZoomEnabled',
        'showPixelGrid',
        'zoom',
      ].sort()
    );
  });

  it('a minimum zoom override on the CURRENT view never leaks into a reset or into another document', () => {
    const current: ViewState = { ...DEFAULT_VIEW_STATE, zoom: 0.03, minimumZoomOverride: 0.03, fitToScreen: false };
    expect('minimumZoomOverride' in resetViewTransformPreservingPreferences(current)).toBe(false);
    expect('minimumZoomOverride' in viewStateForDocument(current, undefined)).toBe(false);
    const other = viewTransformOf({ ...DEFAULT_VIEW_STATE, zoom: 2 });
    expect('minimumZoomOverride' in viewStateForDocument(current, other)).toBe(false);
  });

  it('each transform field is taken from the stored value, never from the current view', () => {
    const current: ViewState = {
      panX: 11,
      panY: 12,
      zoom: 13,
      fitScaleCompensation: 14,
      rotation: 15,
      fitToScreen: true,
      scrubbyZoomEnabled: true,
      showPixelGrid: true,
      minimumZoomOverride: 16,
    };
    const stored: ViewTransform = {
      panX: 21,
      panY: 22,
      zoom: 23,
      fitScaleCompensation: 24,
      rotation: 25,
      fitToScreen: false,
    };
    expect(viewStateForDocument(current, stored)).toEqual({
      ...stored,
      scrubbyZoomEnabled: true,
      showPixelGrid: true,
    });
    // viewTransformOf copies each field from the right source field.
    expect(viewTransformOf(current)).toEqual({
      panX: 11,
      panY: 12,
      zoom: 13,
      fitScaleCompensation: 14,
      rotation: 15,
      fitToScreen: true,
      minimumZoomOverride: 16,
    });
  });
});

describe('resetViewTransformPreservingPreferences is byte-identical to its pre-PEWORK-620 body', () => {
  it('2000 seeded inputs agree on value and on JSON key order', () => {
    const rng = mulberry32(620620);
    const tri = (): boolean | undefined => [true, false, undefined][Math.floor(rng() * 3)];
    for (let i = 0; i < 2000; i += 1) {
      const input: ViewState = {
        panX: Math.floor(rng() * 1000) - 500,
        panY: Math.floor(rng() * 1000) - 500,
        zoom: rng() * 40,
        fitScaleCompensation: rng() * 2,
        rotation: Math.floor(rng() * 360),
        fitToScreen: rng() < 0.5,
        scrubbyZoomEnabled: tri(),
        showPixelGrid: tri(),
        ...(rng() < 0.3 ? { minimumZoomOverride: rng() } : {}),
      };
      expect(JSON.stringify(resetViewTransformPreservingPreferences(input))).toBe(JSON.stringify(legacyReset(input)));
    }
  });
});
