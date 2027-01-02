import { act, render } from '@testing-library/react';
import { createElement, useEffect } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { AssetRegistry, getAssetRegistry } from '../asset-registry.ts';
import { replayDurableAtCursor, replayDurableDocument, type DurableReplayResult } from '../durable-replay.ts';
import type { EditorAuthority } from '../editor-authority.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { planHistoryAppend } from '../history-append.ts';
import { buildHistoryReplay } from '../history-replay-build.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { createMaterializationKeyInterner } from '../materialization-key-interner.ts';
import { createMaterializationKey, nestedMaterializationKeys } from '../materialization.ts';
import { takeOutgoingPhotoCensus, isPhotoCensusCurrent, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { StoreProvider, useStore, type PublicAction } from '../StoreContext.tsx';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';

/**
 * PEWORK-2193: nested materialization keys of superseded durable revisions are never released.
 *
 * `materialization.ts` interns every captured layer key of a Sample All Layers stroke in a module table. The key names
 * `documentId`, `baselineAssetGeneration` and `operationSetRevision`, and the Store passes the accepted `durableRevision`
 * as the last, so every accepted edit re-interns every captured layer in a new namespace and leaves the old one behind.
 *
 * MISSING BOUNDARY: the module exports only `nestedMaterializationKeys()`, a read. Nothing releases a namespace on an
 * accepted transition, on a refused candidate or on leaving a document; the only bound is the private 1024-entry LRU.
 * So the desired behaviour is asserted on that read alone (`it.fails`; no entrypoint is invented here), and each such
 * case has ordinary cases over the same snapshot that prove the same predicate selects real entries. The scenarios run
 * in `beforeAll`, so a broken setup fails the suite instead of satisfying `it.fails`.
 *
 * When cleanup lands (PE2192): the `it.fails` cases turn red and become plain tests; the cases named "BASELINE" record
 * today's retention and are to be replaced. Every other case must stay green: the accepted namespace and another
 * document's are kept, nothing is released while a candidate is only being built, a namespace number can come back
 * (revision restarts at 1 after `unavailable`, so "older" is not "smaller"), and ids are never reissued.
 *
 * Read against materialization.ts 5cf662fb, materialization-key-interner.ts (PEWORK-361, not wired in),
 * outgoing-photo-census.ts 18afb652.
 *
 * LIMITS. The Store, its append reducer, History plan, compositor and key builder are the real ones; canvases are the
 * jsdom stand-ins, so pixels mean nothing and every composed presentation may fall back to legacy layers (the keys
 * are interned either way). Documents use blank layers, so the asset generation does not move. Only key strings are
 * counted: no RSS, heap or timing claim. The alias cases replay documents without a Store, and the census cases give
 * the real census an idle stand-in Store. Provider teardown and native behaviour are not covered.
 */

/** Records the authority each mounted Store makes, so a History plan can be offered to it. It changes nothing. */
const created = vi.hoisted(() => ({ authorities: [] as unknown[] }));
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  return {
    ...actual,
    createEditorAuthority: (...args: Parameters<typeof actual.createEditorAuthority>) => {
      const authority = actual.createEditorAuthority(...args);
      created.authorities.push(authority);
      return authority;
    },
  };
});

const size = { width: 40, height: 20 };
const frame = { x: 0, y: 0, ...size };
const LRU_LIMIT = 1024;

const blank = (id: string, order: number, color: string): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { ...frame },
  presentationBounds: null,
  source: { kind: 'blank', color, opacity: 1, isBedrock: false, pos: { ...frame } },
  operations: [],
});

const twoLayers = (): LayersRecord => ({
  bottom: blank('bottom', 0, '#ff0000'),
  top: blank('top', 1, '#00000000'),
});

const baseline = (layers: LayersRecord): HistoryItem => ({
  id: 'baseline',
  actionName: OPEN_DOCUMENT_ACTION,
  layerId: 'bottom',
  documentSource: { layers, size, frame },
});

/** A Sample All Layers Smudge; even strokes land on `top` and odd ones on `bottom`. */
const stroke = (documentId: string, index: number, layerId?: string, strength = 80): HistoryItem => ({
  id: `${documentId}-s${index}`,
  actionName: TOOL_ACTION,
  layerId: layerId ?? (index % 2 === 0 ? 'top' : 'bottom'),
  args: {
    toolName: 'smudge',
    size: 4,
    hardness: 100,
    strength,
    points: [
      { x: 2 + index, y: 10 },
      { x: 8 + index, y: 10 },
    ],
    algorithm: 2,
    layerBounds: { ...frame },
    documentBounds: { ...frame },
    sampleAllLayers: true,
  },
});

type Namespace = { documentId: string; baselineAssetGeneration: number; operationSetRevision: number };

const namespaceOf = (key: string): Namespace => {
  const { documentId, baselineAssetGeneration, operationSetRevision } = JSON.parse(key) as Namespace;
  return { documentId, baselineAssetGeneration, operationSetRevision };
};

const entriesOf = (keys: readonly string[], documentId: string) =>
  keys.filter((key) => namespaceOf(key).documentId === documentId);

/** Entries per `generation/revision` of one document. */
const countByNamespace = (keys: readonly string[], documentId: string) => {
  const counts: Record<string, number> = {};
  for (const key of entriesOf(keys, documentId)) {
    const { baselineAssetGeneration, operationSetRevision } = namespaceOf(key);
    const name = `${baselineAssetGeneration}/${operationSetRevision}`;
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
};

const codeUnits = (keys: readonly string[]) => keys.reduce((sum, key) => sum + key.length, 0);

const newSince = (before: readonly string[]) => {
  const known = new Set(before);
  return nestedMaterializationKeys().filter((key) => !known.has(key));
};

function mountStore() {
  const authorityIndex = created.authorities.length;
  const ref: { current: ReturnType<typeof useStore> | null } = { current: null };
  const owner: { current: ReturnType<typeof useEditorWorkspace> | null } = { current: null };
  const Probe = () => {
    const value = useStore();
    const workspace = useEditorWorkspace();
    useEffect(() => {
      ref.current = value;
      owner.current = workspace;
    });
    return null;
  };
  const { unmount } = render(
    createElement(StoreProvider, { children: createElement(WorkspaceProvider, { children: createElement(Probe) }) })
  );
  const store = () => ref.current![0];
  const state = () => store().getCurrentState();
  const dispatch = (action: PublicAction) =>
    act(async () => {
      ref.current![1](action);
    });
  /** The composition that follows an accepted transition has published its record: its key producers are done. */
  const settled = () =>
    act(async () => {
      const started = Date.now();
      while (state().durablePresentation.status === 'unpublished') {
        if (Date.now() - started > 10_000) throw new Error('no durable presentation record was published');
        await new Promise((resolve) => {
          setTimeout(resolve, 2);
        });
      }
    });
  const openPayload = (documentId: string, strokes: number) => {
    const layers = twoLayers();
    const history = [
      baseline(layers),
      ...Array.from({ length: strokes }, (_, index) => stroke(documentId, index)),
    ] as HistoryItem[];
    return {
      documentId,
      history,
      historyIndex: strokes,
      updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: 'photo.png' },
    };
  };
  const open = (documentId: string, strokes: number) =>
    dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload(documentId, strokes) });
  /** One accepted append, planned by the real append boundary and published by the Store's own reducer. */
  const append = async () => {
    const before = state();
    const item = stroke(before.documentId, before.history.length - 1);
    const planned = planHistoryAppend({
      item,
      timeline: { entries: before.history, cursor: before.historyIndex, branchRevision: before.branchRevision },
      currentFrame: before.documentFrame,
      currentLayer: before.layers[item.layerId],
      id: item.id,
    });
    await dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {},
        historyItem: planned.entry,
        durableEntry: planned.durableEntry,
        durableDiagnostics: planned.diagnostics,
      },
    });
    await settled();
  };
  /** Open a second photo beside the live one, as the workspace does it: the live one is parked. Returns its session. */
  const addPhoto = async (documentId: string, strokes: number) => {
    const parked = owner.current!.workspace.getSnapshot().activeId!;
    await act(async () => {
      const outcome = owner.current!.addPhoto({ label: 'photo.png', payload: openPayload(documentId, strokes) });
      if (!outcome.ok) throw new Error(`the second photo was refused: ${outcome.reason}`);
    });
    if (state().documentId !== documentId) throw new Error('the second photo is not live');
    return parked;
  };
  /** Makes another open photo live; returns the session that was live. */
  const switchTo = async (sessionId: string, documentId: string) => {
    const left = owner.current!.workspace.getSnapshot().activeId!;
    await act(async () => {
      const outcome = await owner.current!.workspace.switchTo(sessionId);
      if (!outcome.ok) throw new Error(`the switch was refused: ${outcome.reason}`);
    });
    if (state().documentId !== documentId) throw new Error('the switch did not make the photo live');
    return left;
  };
  return {
    store,
    state,
    dispatch,
    settled,
    open,
    append,
    addPhoto,
    switchTo,
    unmount,
    authority: () => created.authorities[authorityIndex] as EditorAuthority,
  };
}

/** The accepted snapshot as a key producer sees it; `keyAll` keys every layer of it. */
function acceptedSnapshot(mounted: ReturnType<typeof mountStore>) {
  const state = mounted.state();
  const document = state.durableDocument!;
  const replay = replayDurableAtCursor(document, document.cursor);
  const registry = getAssetRegistry();
  const request = {
    documentId: state.documentId,
    baselineAssetGeneration: registry.getDocumentGeneration(state.documentId),
    operationSetRevision: document.durableRevision,
    pixelGridFrame: replay.frame,
    assetRegistry: registry,
  };
  const keyAll = () => ({
    top: createMaterializationKey(replay.layers.top!, request),
    bottom: createMaterializationKey(replay.layers.bottom!, request),
  });
  return { revision: document.durableRevision, request, keyAll };
}

/** Keys the snapshot and says how many entries that added: 0 is a warm hit on everything it names. */
function rekey(snapshot: ReturnType<typeof acceptedSnapshot>) {
  const before = nestedMaterializationKeys();
  const keys = snapshot.keyAll();
  return { keys, added: newSince(before).length };
}

describe('PEWORK-2193: ten accepted appends on A while B is parked', () => {
  const A = 'keyret-append-a';
  const B = 'keyret-append-b';
  const appends = 10;
  const revisions: {
    revision: number;
    namespaces: Namespace[];
    entries: number;
    warm: ReturnType<typeof rekey>;
    snapshot: ReturnType<typeof acceptedSnapshot>;
  }[] = [];
  let bBefore: ReturnType<typeof rekey>;
  let bEntriesBefore: string[];
  let bAfter: ReturnType<typeof rekey>;
  let bRevisionAfter: number;
  let bEntriesAfter: string[];
  /** Taken once the last append has settled, before any superseded snapshot is keyed again. */
  let atRest: readonly string[];
  let priorRekeysAdded: number[];

  beforeAll(async () => {
    const mounted = mountStore();
    await mounted.open(A, 2);
    const sessionA = await mounted.addPhoto(B, 1);
    await mounted.append();
    bBefore = rekey(acceptedSnapshot(mounted));
    bEntriesBefore = entriesOf(nestedMaterializationKeys(), B);
    const sessionB = await mounted.switchTo(sessionA, A);
    for (let step = 0; step < appends; step++) {
      await mounted.append();
      const snapshot = acceptedSnapshot(mounted);
      const warm = rekey(snapshot);
      const own = entriesOf(nestedMaterializationKeys(), A)
        .map(namespaceOf)
        .filter((namespace) => namespace.operationSetRevision === snapshot.revision);
      revisions.push({ revision: snapshot.revision, namespaces: own, entries: own.length, warm, snapshot });
    }
    atRest = nestedMaterializationKeys();

    await mounted.switchTo(sessionB, B);
    const backOnB = acceptedSnapshot(mounted);
    bRevisionAfter = backOnB.revision;
    bAfter = rekey(backOnB);
    bEntriesAfter = entriesOf(nestedMaterializationKeys(), B);

    priorRekeysAdded = revisions.slice(0, -1).map(({ snapshot }) => rekey(snapshot).added);
    mounted.unmount();
  });

  it('stays below the LRU limit, so nothing here was ever evicted', () => {
    expect(atRest.length).toBeLessThan(LRU_LIMIT);
  });

  it('gives every accepted revision a namespace of its own, read from the key itself', () => {
    expect(revisions.map(({ revision }) => revision)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    for (const { revision, namespaces } of revisions) {
      for (const namespace of namespaces) {
        expect(namespace).toEqual({ documentId: A, baselineAssetGeneration: 0, operationSetRevision: revision });
      }
    }
    // One captured layer record per stroke plus one: 3 strokes at revision 2, 12 at revision 11.
    expect(revisions.map(({ entries }) => entries)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    // The Store's composition interned exactly what the builder names: keying the accepted snapshot again adds nothing.
    expect(revisions.map(({ warm }) => warm.added)).toEqual(Array(appends).fill(0));
    for (const { snapshot, warm } of revisions.slice(-1)) expect(snapshot.keyAll()).toEqual(warm.keys);
  });

  it('changes the namespace of a layer that the edit did not touch', () => {
    const [previous, last] = revisions.slice(-2);
    // The last append (the twelfth stroke, index 11) is on `bottom`.
    const before = JSON.parse(previous!.warm.keys.top) as Record<string, unknown>;
    const after = JSON.parse(last!.warm.keys.top) as Record<string, unknown>;
    expect(after.operations).toEqual(before.operations);
    expect(after.source).toEqual(before.source);
    expect([before.operationSetRevision, after.operationSetRevision]).toEqual([10, 11]);
    expect(last!.warm.keys.top).not.toBe(previous!.warm.keys.top);
  });

  it('keeps B exactly while A advances and B is switched back to', () => {
    // A photo opened beside another starts at the live one's revision plus one: B opens at 2 and one append makes 3.
    expect(bRevisionAfter).toBe(3);
    expect(bAfter.added).toBe(0);
    expect(bAfter.keys).toEqual(bBefore.keys);
    expect(bEntriesBefore).toHaveLength(3);
    expect(new Set(bEntriesAfter)).toEqual(new Set(bEntriesBefore));
  });

  it('keeps the whole accepted namespace of A', () => {
    expect(countByNamespace(atRest, A)['0/11']).toBe(13);
  });

  it('BASELINE (today): all ten namespaces of A are retained, 85 entries for the 13 that are current', () => {
    const retained = entriesOf(atRest, A);
    const current = retained.filter((key) => namespaceOf(key).operationSetRevision === 11);
    expect(countByNamespace(atRest, A)).toEqual({
      '0/2': 4,
      '0/3': 5,
      '0/4': 6,
      '0/5': 7,
      '0/6': 8,
      '0/7': 9,
      '0/8': 10,
      '0/9': 11,
      '0/10': 12,
      '0/11': 13,
    });
    expect([retained.length, current.length]).toEqual([85, 13]);
    expect(codeUnits(retained)).toBeGreaterThan(4 * codeUnits(current));
    // Still hits, not merely strings: keying any superseded snapshot again adds nothing.
    expect(priorRekeysAdded).toEqual(Array(appends - 1).fill(0));
  });

  it.fails('OPEN: retains nothing of a superseded revision of A once the accepted one has settled', () => {
    expect(Object.keys(countByNamespace(atRest, A))).toEqual(['0/11']);
  });
});

describe('PEWORK-2193: navigation rebuild and revision restart', () => {
  const A = 'keyret-nav-a';
  const B = 'keyret-nav-b';
  let revisionsSeen: number[];
  let atSeven: Record<string, number>;
  let atEight: Record<string, number>;
  let atOne: Record<string, number>;
  let atReissuedTwo: Record<string, number>;
  let presentations: string[];
  let eightWarm: ReturnType<typeof rekey>;
  let oneWarm: ReturnType<typeof rekey>;
  let bBefore: ReturnType<typeof rekey>;
  let bAfter: ReturnType<typeof rekey>;

  beforeAll(async () => {
    const mounted = mountStore();
    await mounted.open(A, 2);
    for (let step = 0; step < 6; step++) await mounted.append();
    const sessionA = await mounted.addPhoto(B, 1);
    await mounted.append();
    bBefore = rekey(acceptedSnapshot(mounted));
    const sessionB = await mounted.switchTo(sessionA, A);
    revisionsSeen = [mounted.state().durableDocument!.durableRevision];
    atSeven = countByNamespace(nestedMaterializationKeys(), A);

    /** The navigation as the History hook makes it: its replay, the Store's rebuild, then the presentation. */
    const navigate = async (index: number) => {
      const accepted = mounted.state();
      const timeline = { entries: accepted.history, cursor: index, branchRevision: accepted.branchRevision };
      const replay = buildHistoryReplay({
        accepted,
        entries: timeline.entries,
        targetIndex: timeline.cursor,
        switched: false,
        dpr: 1,
      });
      await mounted.dispatch({ type: 'APPLY_HISTORY_REPLAY', payload: { updates: replay.updates, timeline } });
      await act(async () => {
        const outcome = await mounted.store().publishDurableNavigationPresentation();
        presentations.push(outcome.status === 'stale' ? `stale:${outcome.reason}` : 'published');
      });
    };
    presentations = [];

    await navigate(mounted.state().history.length - 2);
    revisionsSeen.push(mounted.state().durableDocument!.durableRevision);
    eightWarm = rekey(acceptedSnapshot(mounted));
    atEight = countByNamespace(nestedMaterializationKeys(), A);

    await mounted.dispatch({ type: 'SET_DURABLE_STATUS', payload: { status: 'unavailable', diagnostics: [] } });
    revisionsSeen.push(mounted.state().durableDocument?.durableRevision ?? 0);
    await navigate(mounted.state().historyIndex - 1);
    revisionsSeen.push(mounted.state().durableDocument!.durableRevision);
    oneWarm = rekey(acceptedSnapshot(mounted));
    atOne = countByNamespace(nestedMaterializationKeys(), A);

    await navigate(mounted.state().historyIndex + 1);
    revisionsSeen.push(mounted.state().durableDocument!.durableRevision);
    atReissuedTwo = countByNamespace(nestedMaterializationKeys(), A);

    await mounted.switchTo(sessionB, B);
    bAfter = rekey(acceptedSnapshot(mounted));
    mounted.unmount();
  });

  it('increments 7 to 8 on a navigation rebuild, restarts at 1 after unavailable and reissues 2', () => {
    expect(revisionsSeen).toEqual([7, 8, 0, 1, 2]);
    expect(presentations).toEqual(['published', 'published', 'published']);
    expect(eightWarm.added).toBe(0);
    expect(oneWarm.added).toBe(0);
    expect(atEight['0/8']).toBeGreaterThan(0);
    expect(atOne['0/1']).toBeGreaterThan(0);
  });

  it('keeps B exactly across the navigations and the restart', () => {
    expect(bAfter.added).toBe(0);
    expect(bAfter.keys).toEqual(bBefore.keys);
  });

  it('BASELINE (today): every earlier namespace survives, and a reissued number lands on retained entries', () => {
    expect(atSeven).toEqual({ '0/2': 4, '0/3': 5, '0/4': 6, '0/5': 7, '0/6': 8, '0/7': 9 });
    expect(atEight).toEqual({ ...atSeven, '0/8': 8 });
    expect(atOne).toEqual({ ...atEight, '0/1': 7 });
    // The restarted 2 is the same name over later work: it hits the four retained entries of the old 2 and adds four.
    expect(atReissuedTwo).toEqual({ ...atOne, '0/2': 8 });
  });

  it.fails('OPEN: after the accepted 7 to 8 rebuild, only revision 8 of A remains', () => {
    expect(Object.keys(atEight)).toEqual(['0/8']);
  });

  it.fails('OPEN: after the restart at 1, no numerically higher namespace of A remains', () => {
    expect(Object.keys(atOne)).toEqual(['0/1']);
  });
});

describe('PEWORK-2193: a refused History plan and its retry both build revision 8', () => {
  const A = 'keyret-plan-a';
  const held: { accepted: number; counts: Record<string, number> }[] = [];
  let outcomes: unknown[];
  let beforeAttempt: readonly string[];
  let leftByRefusal: readonly string[];
  let afterRefusal: { revision: number; counts: Record<string, number> };
  let retryAdded: number;
  let acceptedWarm: ReturnType<typeof rekey>;
  let acceptedCounts: Record<string, number>;

  beforeAll(async () => {
    const mounted = mountStore();
    await mounted.open(A, 2);
    for (let step = 0; step < 6; step++) await mounted.append();

    const offer = async (accept: boolean) => {
      const result = mounted.authority().holdOperation('undo');
      if (!('held' in result)) throw new Error(`the operation was refused: ${result.refused}`);
      const base = mounted.state();
      const plan = { base, request: { kind: 'jump' as const, historyId: base.history[base.history.length - 2]!.id } };
      await act(async () => {
        outcomes.push(
          await mounted.store().publishHistoryPlan(plan, result.held, () => {
            // The candidate is composed and drawn here, and nothing is accepted yet.
            held.push({
              accepted: mounted.state().durableDocument!.durableRevision,
              counts: countByNamespace(nestedMaterializationKeys(), A),
            });
            return accept;
          })
        );
      });
      result.held.release();
    };
    outcomes = [];
    beforeAttempt = nestedMaterializationKeys();
    await offer(false);
    leftByRefusal = newSince(beforeAttempt);
    afterRefusal = {
      revision: mounted.state().durableDocument!.durableRevision,
      counts: countByNamespace(nestedMaterializationKeys(), A),
    };
    const beforeRetry = nestedMaterializationKeys();
    await offer(true);
    retryAdded = newSince(beforeRetry).length;
    acceptedWarm = rekey(acceptedSnapshot(mounted));
    acceptedCounts = countByNamespace(nestedMaterializationKeys(), A);
    mounted.unmount();
  });

  it('holds the accepted revision 7 while the candidate 8 is built, and accepts 8 on the retry', () => {
    expect(outcomes).toEqual([
      { status: 'refused', reason: 'paint' },
      expect.objectContaining({ status: 'published' }),
    ]);
    expect(held.map(({ accepted }) => accepted)).toEqual([7, 7]);
    // Both attempts compose under the same number, with revision 7 whole beside it.
    expect(held.map(({ counts }) => [counts['0/7'], counts['0/8']])).toEqual([
      [9, 8],
      [9, 8],
    ]);
    expect(afterRefusal.revision).toBe(7);
    expect(afterRefusal.counts['0/7']).toBe(9);
  });

  it('keeps every entry of the accepted 8, which the refused candidate had named first', () => {
    expect(acceptedWarm.added).toBe(0);
    expect(acceptedCounts['0/8']).toBe(8);
  });

  it('BASELINE (today): the refused candidate leaves its 8 entries, and the retry only hits them', () => {
    expect(leftByRefusal.map((key) => namespaceOf(key).operationSetRevision)).toEqual(Array(8).fill(8));
    expect(retryAdded).toBe(0);
    expect(acceptedCounts['0/7']).toBe(9);
  });

  it.fails('OPEN: a refused candidate leaves no entry of its own behind', () => {
    expect(leftByRefusal).toHaveLength(0);
  });
});

describe('PEWORK-2193: release must never let a nested id stand for two keys', () => {
  /** `top` is painted once over a `bottom` that was painted once before it, with the given strength. */
  function lowerCapture(bottomStrength: number): DurableReplayResult {
    const documentId = 'keyret-alias';
    return replayDurableDocument(
      legacyHistoryToDurable(
        [baseline(twoLayers()), stroke(documentId, 1, 'bottom', bottomStrength), stroke(documentId, 2, 'top')],
        { documentId }
      ).document
    );
  }
  const requestFor = (documentId: string, operationSetRevision: number) => ({
    documentId,
    baselineAssetGeneration: 0,
    operationSetRevision,
    assetRegistry: new AssetRegistry(),
  });
  type Sample = [number, unknown, [unknown, number][]];
  type Outer = Record<string, unknown> & { documentSamples: Sample[] };
  const request = requestFor('keyret-alias', 3);

  /** The outer key with its nested ids replaced by what `intern` issues for the captured keys they stand for. */
  function describeWith(replay: DurableReplayResult, intern: (key: string) => number) {
    const outer = JSON.parse(createMaterializationKey(replay.layers.top!, request)) as Outer;
    const samples = Object.values(replay.layers.top!.documentSamples!);
    outer.documentSamples = outer.documentSamples.map(([index, sampleFrame, layers], at): Sample => {
      const sample = samples[at]!;
      const captured = Object.values(sample.layers).sort((a, b) => a.snapshot.order - b.snapshot.order);
      const nested = captured.map((layer) =>
        createMaterializationKey(layer, { ...request, pixelGridFrame: sample.frame })
      );
      return [index, sampleFrame, layers.map(([snapshot], layer) => [snapshot, intern(nested[layer]!)])];
    });
    return JSON.stringify(outer);
  }
  const blankedIds = (key: string) => {
    const outer = JSON.parse(key) as Outer;
    for (const [, , layers] of outer.documentSamples) for (const layer of layers) layer[1] = 0;
    return outer;
  };

  it('tells two histories that differ only in the lower captured operation apart, by the ids alone', () => {
    const first = createMaterializationKey(lowerCapture(80).layers.top!, request);
    const second = createMaterializationKey(lowerCapture(40).layers.top!, request);
    expect(first).not.toBe(second);
    expect(blankedIds(first)).toEqual(blankedIds(second));
    expect(createMaterializationKey(lowerCapture(80).layers.top!, request)).toBe(first);
  });

  it('would alias them if ids restarted: a private model over the PEWORK-361 interner', () => {
    const fresh = () => {
      const interner = createMaterializationKeyInterner({ maxEntries: 8, maxCodeUnits: 100_000 });
      return (key: string) => interner.intern(key);
    };
    expect(describeWith(lowerCapture(80), fresh())).toBe(describeWith(lowerCapture(40), fresh()));
    const kept = fresh();
    expect(describeWith(lowerCapture(80), kept)).not.toBe(describeWith(lowerCapture(40), kept));
  });

  it('never collides across namespaces', () => {
    const replay = lowerCapture(80);
    const keys = [
      requestFor('keyret-alias', 3),
      requestFor('keyret-alias', 4),
      requestFor('keyret-other', 3),
      { ...requestFor('keyret-alias', 3), baselineAssetGeneration: 1 },
    ].map((other) => createMaterializationKey(replay.layers.top!, other));
    expect(new Set(keys).size).toBe(4);
  });
});

// Keep this block last: it fills the module table to its LRU limit, which evicts what the blocks above interned.
describe('PEWORK-2193: the outgoing-photo census over the nested keys', () => {
  function censusSources(): PhotoCensusSources {
    const state = {
      documentId: 'census-doc',
      documentRevision: 1,
      selections: [],
      activeSelectionId: null,
      selectionDraft: { status: 'idle' },
      toolName: 'draw',
      durableRenderProjection: null,
      selectionClipboard: null,
    };
    const store = {
      getCurrentState: () => state,
      replayAnchor: { current: null },
      previewLayers: { current: {} },
      currentArgs: { current: { toolName: 'draw' } },
      currentArgsForCommit: { current: { toolName: 'draw' } },
      transientToolPreview: { current: false },
      hasPendingHistoryReplayPresentation: () => false,
      canvasRef: { current: null },
      toolOverlayRef: { current: null },
      rectOverlayRef: { current: null },
      selectionAntsOverlayRef: { current: null },
      censusPresentationHoldings: () => [],
    };
    return { store: store as never, registry: new AssetRegistry(), openDocumentIds: () => ['census-doc'] };
  }

  type Observation = { current: boolean; before: readonly string[]; after: readonly string[] };
  let newestHit: Observation;
  let oldestHit: Observation;
  let eviction: Observation;

  beforeAll(() => {
    // One layer, one stroke: one nested key per namespace, and equal length for equal-length document ids.
    const replay = replayDurableDocument(
      legacyHistoryToDurable(
        [baseline({ bottom: blank('bottom', 0, '#ff0000') }), stroke('keyret-census', 1, 'bottom')],
        { documentId: 'keyret-census' }
      ).document
    );
    const registry = new AssetRegistry();
    const intern = (index: number) =>
      createMaterializationKey(replay.layers.bottom!, {
        documentId: `census-${String(index).padStart(5, '0')}`,
        baselineAssetGeneration: 0,
        operationSetRevision: 1,
        assetRegistry: registry,
      });
    for (let index = 0; index < LRU_LIMIT; index++) intern(index);
    const sources = censusSources();
    const observe = (touch: () => void): Observation => {
      const census = takeOutgoingPhotoCensus(sources);
      if (!census.ok) throw new Error(`the census was refused: ${census.reason} ${census.detail}`);
      const before = nestedMaterializationKeys();
      touch();
      const after = nestedMaterializationKeys();
      return { current: isPhotoCensusCurrent(census, sources), before, after };
    };
    newestHit = observe(() => intern(LRU_LIMIT - 1));
    oldestHit = observe(() => intern(0));
    eviction = observe(() => intern(LRU_LIMIT));
  });

  it('stays current through a hit on the newest key, which moves nothing', () => {
    expect(newestHit.before).toHaveLength(LRU_LIMIT);
    expect(newestHit.after).toEqual(newestHit.before);
    expect(newestHit.current).toBe(true);
  });

  it('sees a hit on the oldest key as a reorder of the same keys and the same size', () => {
    expect(oldestHit.after).toEqual([...oldestHit.before.slice(1), oldestHit.before[0]]);
    expect(codeUnits(oldestHit.after)).toBe(codeUnits(oldestHit.before));
  });

  it('refuses after an eviction that swaps one key for another of equal length', () => {
    expect(eviction.after).toHaveLength(LRU_LIMIT);
    expect(codeUnits(eviction.after)).toBe(codeUnits(eviction.before));
    expect(eviction.after.filter((key) => !eviction.before.includes(key))).toHaveLength(1);
    expect(eviction.current).toBe(false);
  });

  it.fails('OPEN: stays current when a hit only reordered the nested keys', () => {
    expect(oldestHit.current).toBe(true);
  });
});
