/**
 * PEWORK-1331 design fixture. The manifest/timeline below is a proposed test oracle,
 * NOT the app's document schema or a new history/persistence implementation. The
 * real AssetRegistry, session token and ledger primitives are used only in isolation.
 */
import { describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import type { AssetId } from '../history-model.ts';
import {
  captureDataToken,
  capturePresentationToken,
  checkDataToken,
  checkPresentationToken,
  type SessionObservation,
} from '../../engine/workspace/session-identity.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { acquireHolder } from '../../engine/memory/workspace-holder-lease.ts';

const WIDTH = 7;
const HEIGHT = 5;
const BYTES = WIDTH * HEIGHT * 4;
const PARENT_WIDTH = 25;
const PARENT_HEIGHT = 10;
const PARENT = 'parent-lifetime';
const CHILD = 'child-lifetime';

type Color = 'red' | 'yellow' | 'green' | 'magenta' | 'blue' | 'cyan' | 'white';
type Mark = readonly [x: number, y: number, color: Color];
const COLORS: Readonly<Record<Color, readonly [number, number, number, number]>> = {
  red: [255, 0, 0, 255],
  yellow: [255, 255, 0, 255],
  green: [0, 255, 0, 255],
  magenta: [255, 0, 255, 255],
  blue: [0, 0, 255, 255],
  cyan: [0, 255, 255, 255],
  white: [255, 255, 255, 255],
};
const plane = (marks: readonly Mark[], width: number, height: number) => {
  const result = new Uint8Array(width * height * 4);
  for (const [x, y, color] of marks) {
    if (x < 0 || x >= width || y < 0 || y >= height) throw new Error('fixture mark outside plane');
    result.set(COLORS[color], (y * width + x) * 4);
  }
  return result;
};

type AssetKey = 'base' | 'overlay0' | 'overlay1';
type SourceId = 'shared' | 'independent';
type RevisionId = 'shared0' | 'shared1' | 'independent0' | 'independent1';
type Revision = Readonly<{
  source: SourceId;
  // Layer order is bottom-first, not a pre-flattened raster.
  layers: readonly Readonly<{ id: string; asset: AssetKey }>[];
}>;
type Instance = Readonly<{ id: string; source: SourceId; x: number; y: number; rotation: 'none' | 'right-angle' }>;
type Cursor = Readonly<Record<SourceId, RevisionId>>;
type Manifest = Readonly<{
  version: 1;
  assets: Readonly<Record<AssetKey, readonly Mark[]>>;
  revisions: Readonly<Record<RevisionId, Revision>>;
  instances: readonly Instance[];
  timeline: readonly Cursor[];
  cursor: number;
}>;
const revision = (source: SourceId, top: AssetKey): Revision => ({
  source,
  layers: [
    { id: 'bottom', asset: 'base' },
    { id: 'top', asset: top },
  ],
});
const ORIGINAL: Cursor = { shared: 'shared0', independent: 'independent0' };
const SHARED_EDIT: Cursor = { shared: 'shared1', independent: 'independent0' };
const INDEPENDENT_EDIT: Cursor = { shared: 'shared1', independent: 'independent1' };

/** Three non-overlapping placements: A and B share a source; C has an independent identity but initially equal bytes. */
const fixture = (): Manifest => ({
  version: 1,
  assets: {
    base: [
      [0, 0, 'red'],
      [1, 1, 'yellow'],
      [6, 4, 'green'],
      [2, 3, 'magenta'],
    ],
    overlay0: [
      [1, 1, 'blue'],
      [5, 0, 'cyan'],
    ],
    overlay1: [
      [2, 3, 'blue'],
      [5, 4, 'white'],
    ],
  },
  revisions: {
    shared0: revision('shared', 'overlay0'),
    shared1: revision('shared', 'overlay1'),
    independent0: revision('independent', 'overlay0'),
    independent1: revision('independent', 'overlay1'),
  },
  instances: [
    { id: 'A', source: 'shared', x: 1, y: 1, rotation: 'none' },
    { id: 'B', source: 'shared', x: 10, y: 1, rotation: 'right-angle' },
    { id: 'C', source: 'independent', x: 17, y: 2, rotation: 'none' },
  ],
  timeline: [ORIGINAL, SHARED_EDIT, INDEPENDENT_EDIT],
  cursor: 2,
});

// Independent, explicit parent-space pixel coordinates; never calculated from the transforms above.
const A0: readonly Mark[] = [
  [1, 1, 'red'],
  [2, 2, 'blue'],
  [7, 5, 'green'],
  [3, 4, 'magenta'],
  [6, 1, 'cyan'],
];
const A1: readonly Mark[] = [
  [1, 1, 'red'],
  [2, 2, 'yellow'],
  [7, 5, 'green'],
  [3, 4, 'blue'],
  [6, 5, 'white'],
];
const B0: readonly Mark[] = [
  [14, 1, 'red'],
  [13, 2, 'blue'],
  [10, 7, 'green'],
  [11, 3, 'magenta'],
  [14, 6, 'cyan'],
];
const B1: readonly Mark[] = [
  [14, 1, 'red'],
  [13, 2, 'yellow'],
  [10, 7, 'green'],
  [11, 3, 'blue'],
  [10, 6, 'white'],
];
const C0: readonly Mark[] = [
  [17, 2, 'red'],
  [18, 3, 'blue'],
  [23, 6, 'green'],
  [19, 5, 'magenta'],
  [22, 2, 'cyan'],
];
const C1: readonly Mark[] = [
  [17, 2, 'red'],
  [18, 3, 'yellow'],
  [23, 6, 'green'],
  [19, 5, 'blue'],
  [22, 6, 'white'],
];
const expected = (...marks: readonly (readonly Mark[])[]) => plane(marks.flat(), PARENT_WIDTH, PARENT_HEIGHT);

type TestBitmap = ImageBitmap & { readonly pixels: readonly number[] };
function fixtureBitmap(marks: readonly Mark[]) {
  // A fake immutable raster handle, not a browser bitmap or GPU allocation. Registry
  // ownership/reachability is real; pixel math below is a small fixture projection.
  const close = vi.fn();
  const handle = {
    width: WIDTH,
    height: HEIGHT,
    pixels: Object.freeze(Array.from(plane(marks, WIDTH, HEIGHT))),
    close,
  } as unknown as TestBitmap;
  return { handle, close };
}

function registerAssets(registry: AssetRegistry, manifest: Manifest, documentId = PARENT) {
  const rasters = {
    base: fixtureBitmap(manifest.assets.base),
    overlay0: fixtureBitmap(manifest.assets.overlay0),
    overlay1: fixtureBitmap(manifest.assets.overlay1),
  };
  const ids = {
    base: registry.registerBaseline(documentId, rasters.base.handle, { ownership: 'adopt' }),
    overlay0: registry.registerBaseline(documentId, rasters.overlay0.handle, { ownership: 'adopt' }),
    overlay1: registry.registerBaseline(documentId, rasters.overlay1.handle, { ownership: 'adopt' }),
  };
  return { rasters, ids };
}

/** The fixture projects only integer translations/right angles and opaque or transparent marks. No interpolation claim. */
async function project(
  registry: AssetRegistry,
  ids: Readonly<Record<AssetKey, AssetId>>,
  manifest: Manifest,
  index: number
): Promise<Uint8Array> {
  const state = manifest.timeline[index];
  if (!state) throw new Error('invalid fixture cursor');
  const output = new Uint8Array(PARENT_WIDTH * PARENT_HEIGHT * 4);
  for (const instance of manifest.instances) {
    const source = manifest.revisions[state[instance.source]];
    if (source.source !== instance.source) throw new Error('wrong source identity');
    const pixels = new Uint8Array(BYTES);
    for (const layer of source.layers) {
      const lease = await registry.resolve(ids[layer.asset]);
      try {
        expect(lease.record.byteSize).toBe(BYTES);
        const raster = (lease.bitmap as TestBitmap).pixels;
        for (let offset = 0; offset < BYTES; offset += 4) {
          const alpha = raster[offset + 3];
          if (alpha !== 0 && alpha !== 255) throw new Error('partial alpha outside fixture');
          if (alpha === 255) pixels.set(raster.slice(offset, offset + 4), offset);
        }
      } finally {
        lease.release();
      }
    }
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const offset = (y * WIDTH + x) * 4;
        if (pixels[offset + 3] === 0) continue;
        const dx = instance.x + (instance.rotation === 'right-angle' ? HEIGHT - 1 - y : x);
        const dy = instance.y + (instance.rotation === 'right-angle' ? x : y);
        if (dx < 0 || dx >= PARENT_WIDTH || dy < 0 || dy >= PARENT_HEIGHT) throw new Error('placement outside fixture');
        const target = (dy * PARENT_WIDTH + dx) * 4;
        if (output[target + 3] !== 0) throw new Error('fixture placements must not overlap');
        output.set(pixels.subarray(offset, offset + 4), target);
      }
    }
  }
  return output;
}

/** Proposed reachability oracle includes all cursor states, including redo. Not a production registry scanner. */
function reachable(manifest: Manifest, ids: Readonly<Record<AssetKey, AssetId>>): Set<AssetId> {
  const result = new Set<AssetId>();
  for (const state of manifest.timeline) {
    for (const instance of manifest.instances) {
      for (const layer of manifest.revisions[state[instance.source]].layers) result.add(ids[layer.asset]);
    }
  }
  return result;
}

describe('embedded-document revision and instance fixture', () => {
  it('updates both shared placements with one parent state, keeps the independent copy unchanged, and revisits exact pixels', async () => {
    const manifest = fixture();
    const registry = new AssetRegistry();
    const { ids, rasters } = registerAssets(registry, manifest);
    try {
      expect(manifest.timeline[0].shared).not.toBe(manifest.timeline[0].independent);
      expect(manifest.revisions.shared0.layers).toEqual(manifest.revisions.independent0.layers);
      expect(manifest.instances.map(({ id, source }) => [id, source])).toEqual([
        ['A', 'shared'],
        ['B', 'shared'],
        ['C', 'independent'],
      ]);
      // Baseline, shared edit, independent edit, undo twice and redo twice.
      for (const [cursor, target] of [
        [0, expected(A0, B0, C0)],
        [1, expected(A1, B1, C0)],
        [2, expected(A1, B1, C1)],
        [1, expected(A1, B1, C0)],
        [0, expected(A0, B0, C0)],
        [1, expected(A1, B1, C0)],
        [2, expected(A1, B1, C1)],
      ] as const) {
        expect(await project(registry, ids, manifest, cursor)).toEqual(target);
      }
      expect(registry.censusHoldings().assets).toHaveLength(3);
      expect(rasters.overlay0.handle.pixels).toEqual(Array.from(plane(manifest.assets.overlay0, WIDTH, HEIGHT)));
      expect(rasters.overlay1.handle.pixels).toEqual(Array.from(plane(manifest.assets.overlay1, WIDTH, HEIGHT)));
      expect(rasters.base.close).not.toHaveBeenCalled();
    } finally {
      registry.shutdown();
    }
    for (const raster of Object.values(rasters)) expect(raster.close).toHaveBeenCalledOnce();
  });

  it('reconstructs the fixture manifest with new runtime asset handles, preserving shared vs independent identity', async () => {
    const before = fixture();
    const first = new AssetRegistry();
    const second = new AssetRegistry();
    const original = registerAssets(first, before);
    try {
      // Only a test fixture JSON roundtrip. No PSD, app Save or recovery format is involved.
      const saved = JSON.stringify({ ...before, cursor: 1 });
      expect(saved).not.toContain(original.ids.overlay1);
      const restored = JSON.parse(saved) as Manifest;
      const reopened = registerAssets(second, restored, 'reopened-parent');
      first.shutdown();
      expect(reopened.ids.overlay1).not.toBe(original.ids.overlay1);
      expect(reopened.rasters.overlay1.handle).not.toBe(original.rasters.overlay1.handle);
      expect(restored.timeline[restored.cursor]).toEqual(SHARED_EDIT);
      expect(await project(second, reopened.ids, restored, restored.cursor)).toEqual(expected(A1, B1, C0));
      expect(await project(second, reopened.ids, restored, 0)).toEqual(expected(A0, B0, C0));
      expect(await project(second, reopened.ids, restored, 2)).toEqual(expected(A1, B1, C1));
    } finally {
      first.shutdown();
      second.shutdown();
    }
  });

  it('retains the revision needed by redo after closing the child; branch removal waits for the last raster lease', async () => {
    const manifest = fixture();
    const registry = new AssetRegistry();
    const { ids, rasters } = registerAssets(registry, manifest);
    try {
      expect(registry.registerBaseline(CHILD, rasters.overlay1.handle)).toBe(ids.overlay1);
      registry.disposeDocument(CHILD);
      expect(rasters.overlay1.close).not.toHaveBeenCalled();

      const undone = { ...manifest, cursor: 0 };
      registry.reconcileDocumentAssets(PARENT, reachable(undone, ids));
      expect(await project(registry, ids, undone, 2)).toEqual(expected(A1, B1, C1));

      const held = await registry.resolve(ids.overlay1);
      try {
        // Branch from the baseline: both source revisions from the discarded redo suffix disappear from this parent.
        const branched = { ...manifest, cursor: 0, timeline: [ORIGINAL] };
        expect(reachable(branched, ids)).toEqual(new Set([ids.base, ids.overlay0]));
        registry.reconcileDocumentAssets(PARENT, reachable(branched, ids));
        expect(rasters.overlay1.close).not.toHaveBeenCalled();
        expect(registry.censusHoldings().assets.find(({ bitmap }) => bitmap === rasters.overlay1.handle)).toMatchObject(
          {
            baselineDocumentIds: [],
            retainCount: 1,
          }
        );
        expect(await project(registry, ids, branched, 0)).toEqual(expected(A0, B0, C0));
      } finally {
        held.release();
      }
      expect(rasters.overlay1.close).toHaveBeenCalledOnce();
      expect(registry.getRecord(ids.overlay1)).toBeUndefined();
      expect(rasters.overlay0.close).not.toHaveBeenCalled();
    } finally {
      registry.shutdown();
    }
  });

  it('keeps an accepted child revision after the child closes, with the old revision still available for Undo', async () => {
    const manifest = fixture();
    const registry = new AssetRegistry();
    const baseline = { ...manifest, timeline: [ORIGINAL], cursor: 0 };
    const { ids, rasters } = registerAssets(registry, manifest);
    try {
      expect(registry.registerBaseline(CHILD, rasters.overlay1.handle)).toBe(ids.overlay1);
      registry.reconcileDocumentAssets(PARENT, reachable(baseline, ids));
      expect(await project(registry, ids, baseline, 0)).toEqual(expected(A0, B0, C0));

      // Model one accepted parent entry containing the source-revision change, not one write per instance.
      const accepted = { ...manifest, timeline: [ORIGINAL, SHARED_EDIT], cursor: 1 };
      const transaction = registry.beginDocumentAssetTransaction(PARENT);
      try {
        expect(registry.registerBaseline(PARENT, rasters.overlay1.handle)).toBe(ids.overlay1);
        transaction.commit();
      } finally {
        transaction.rollback(); // No effect after commit.
      }
      // Never keep a document registration transaction open across an await.
      registry.reconcileDocumentAssets(PARENT, reachable(accepted, ids));
      registry.disposeDocument(CHILD);
      expect(rasters.overlay1.close).not.toHaveBeenCalled();
      expect(await project(registry, ids, accepted, 0)).toEqual(expected(A0, B0, C0));
      expect(await project(registry, ids, accepted, 1)).toEqual(expected(A1, B1, C0));
    } finally {
      registry.shutdown();
    }
  });

  it('rolls back a staged child revision without releasing its child holder or changing the accepted parent', async () => {
    const manifest = fixture();
    const registry = new AssetRegistry();
    const baseline = { ...manifest, timeline: [ORIGINAL], cursor: 0 };
    const { ids, rasters } = registerAssets(registry, manifest);
    try {
      expect(registry.registerBaseline(CHILD, rasters.overlay1.handle)).toBe(ids.overlay1);
      registry.reconcileDocumentAssets(PARENT, reachable(baseline, ids));
      const transaction = registry.beginDocumentAssetTransaction(PARENT);
      expect(registry.registerBaseline(PARENT, rasters.overlay1.handle)).toBe(ids.overlay1);
      transaction.rollback();
      expect(registry.censusHoldings().assets.find(({ bitmap }) => bitmap === rasters.overlay1.handle)).toMatchObject({
        baselineDocumentIds: [CHILD],
        retainCount: 1,
      });
      expect(await project(registry, ids, baseline, 0)).toEqual(expected(A0, B0, C0));
      registry.disposeDocument(CHILD);
      expect(rasters.overlay1.close).toHaveBeenCalledOnce();
      expect(await project(registry, ids, baseline, 0)).toEqual(expected(A0, B0, C0));
    } finally {
      registry.shutdown();
    }
  });
});

const observation = (sessionId: string, patch: Partial<SessionObservation> = {}): SessionObservation => ({
  sessionId,
  revision: 1,
  branchRevision: 0,
  closed: false,
  active: true,
  activationEpoch: 0,
  ...patch,
});

describe('candidate child-save fence using existing token checks (not mounted publication)', () => {
  const parent = observation(PARENT);
  const child = observation(CHILD);
  const parentToken = captureDataToken(parent);
  const childToken = captureDataToken(child);

  // The actual coordinator must obtain both observations and verify source revision
  // and life/branch identity immediately before a single synchronous parent append.
  function attempt(
    parentNow: SessionObservation | null,
    childNow: SessionObservation | null,
    currentSource: RevisionId,
    cancelled: boolean,
    append: () => void
  ) {
    if (
      cancelled ||
      currentSource !== ORIGINAL.shared ||
      !checkDataToken(parentToken, parentNow).ok ||
      !checkDataToken(childToken, childNow).ok
    )
      return false;
    append();
    return true;
  }

  it.each([
    ['parent missing', null, child, 'shared0', false],
    ['parent closed', observation(PARENT, { closed: true }), child, 'shared0', false],
    ['same-name reopened parent', observation('new-parent-lifetime'), child, 'shared0', false],
    ['parent edited', observation(PARENT, { revision: 2 }), child, 'shared0', false],
    ['parent undo/branch ABA', observation(PARENT, { branchRevision: 1 }), child, 'shared0', false],
    ['newer child edit', parent, observation(CHILD, { revision: 2 }), 'shared0', false],
    ['child closed', parent, observation(CHILD, { closed: true }), 'shared0', false],
    ['source superseded despite same parent token', parent, child, 'shared1', false],
    ['cancelled after staging', parent, child, 'shared0', true],
  ] as const)('refuses %s without appending a parent state', (_name, parentNow, childNow, source, cancelled) => {
    const append = vi.fn();
    expect(attempt(parentNow, childNow, source, cancelled, append)).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });

  it('admits only the first of two child saves based on the same captured revision', () => {
    let current = parent;
    let source: RevisionId = 'shared0';
    const append = vi.fn(() => {
      current = observation(PARENT, { revision: 2 });
      source = 'shared1';
    });
    expect(attempt(current, child, source, false, append)).toBe(true);
    expect(attempt(current, child, source, false, append)).toBe(false);
    expect(append).toHaveBeenCalledOnce();
  });

  it('allows a matching data completion to address its parent, but presentation needs a fresh activation', () => {
    // Candidate data-only policy; actual background parent publication is not approved.
    const append = vi.fn();
    const inactiveParent = observation(PARENT, { active: false, activationEpoch: 1 });
    expect(attempt(inactiveParent, child, 'shared0', false, append)).toBe(true);
    expect(append).toHaveBeenCalledOnce();
    const presentation = capturePresentationToken(parent);
    expect(checkPresentationToken(presentation, inactiveParent)).toEqual({ ok: false, reason: 'not-active' });
    expect(checkPresentationToken(presentation, observation(PARENT, { activationEpoch: 2 }))).toEqual({
      ok: false,
      reason: 'activation-changed',
    });
  });
});

describe('exact-revision graph fixtures (small independent path-enumeration oracle)', () => {
  // For these tiny authored DAGs only. Production must use a bounded iterative
  // traversal and longest-path-aware memoization, not exhaustive path enumeration.
  const longestPath = (
    graph: Readonly<Record<string, readonly string[]>>,
    node: string,
    active: readonly string[] = []
  ): number => {
    if (active.includes(node)) throw new Error('revision cycle');
    if (!Object.hasOwn(graph, node)) throw new Error('missing exact revision');
    const edges = graph[node];
    return edges.length === 0 ? 0 : 1 + Math.max(...edges.map((next) => longestPath(graph, next, [...active, node])));
  };

  it('counts shared tails on deeper paths even after a shallow visit; root depth is zero in this fixture', () => {
    const graph = {
      root: ['shared@0', 'a@0'],
      'shared@0': ['leaf@0'],
      'leaf@0': [],
      'a@0': ['b@0'],
      'b@0': ['shared@0'],
    };
    expect(longestPath(graph, 'shared@0')).toBe(1);
    expect(longestPath(graph, 'root')).toBe(4);
    // A cap of 3 rejects the long path despite the earlier valid 2-edge path.
    expect(longestPath({ ...graph, root: ['shared@0'] }, 'root')).toBeLessThanOrEqual(3);
    expect(longestPath(graph, 'root')).toBeGreaterThan(3);
    expect(longestPath({ ...graph, root: ['a@0', 'shared@0'] }, 'root')).toBe(4);
  });

  it('distinguishes immutable revisions of one logical source from an exact-revision back edge', () => {
    const valid = { root: ['a@1'], 'a@1': ['a@0'], 'a@0': [] };
    expect(longestPath(valid, 'root')).toBe(2);
    expect(() => longestPath({ ...valid, 'a@0': ['a@1'] }, 'root')).toThrow('revision cycle');
    expect(() => longestPath({ ...valid, 'a@0': ['a@missing'] }, 'root')).toThrow('missing exact revision');
  });
});

describe('nominal RGBA8 overlap of the fixture under the actual pure workspace ledger', () => {
  it.each([1260, 1259])('admits only at the exact modeled simultaneous-byte boundary (budget %i)', (budget) => {
    const ledger = new WorkspaceMemoryLedger(budget);
    const hold = (identity: string) => {
      const result = acquireHolder(ledger, identity, BYTES);
      if (!result.ok) throw new Error(result.message);
      return result.lease;
    };
    // Two independent source identities may initially have the same physical raster asset.
    const old = [
      hold('base-object'),
      hold('base-object'),
      hold('overlay0-object'),
      hold('overlay0-object'),
      hold('old-A'),
      hold('old-B'),
      hold('old-C'),
    ];
    try {
      expect(ledger.snapshot()).toMatchObject({ liveBytes: 700, liveAllocations: 5 });
      // New overlay revision (140), two staged changed placements (280), and one nested flatten scratch (140).
      // This is only an aggregate pre-allocation reservation. Do not materialize separate raster objects
      // under one aggregate identity; a production plan must split into per-backing holders.
      const tentative = ledger.tryReserve(420, 140);
      if (budget === 1260) {
        expect(tentative.ok).toBe(true);
        if (!tentative.ok) throw new Error(tentative.message);
        expect(ledger.snapshot()).toMatchObject({
          liveBytes: 700,
          unmaterializedBytes: 420,
          headroomBytes: 140,
          availableBytes: 0,
        });
        // A cancelled but unsettled producer must continue to consume the modeled reservation.
        tentative.reservation.cancel();
        expect(ledger.snapshot()).toMatchObject({
          liveBytes: 700,
          unmaterializedBytes: 420,
          headroomBytes: 140,
          cancelledBytes: 560,
          availableBytes: 0,
        });
        expect(ledger.tryReserve(1)).toMatchObject({ ok: false, code: 'over-budget' });
        tentative.reservation.drain(); // Simulated producer settlement; no allocation actually started.
      } else {
        expect(tentative).toMatchObject({ ok: false, code: 'over-budget', needed: 560, available: 559 });
      }
      expect(ledger.snapshot()).toMatchObject({ liveBytes: 700, unmaterializedBytes: 0, headroomBytes: 0 });
      ledger.assertConsistent();
    } finally {
      for (const lease of old) lease.release();
    }
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, availableBytes: budget, liveAllocations: 0 });
  });
});
