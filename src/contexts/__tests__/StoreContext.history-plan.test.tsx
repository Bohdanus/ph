/**
 * The private History command's publication (PEWORK-1672): the plan's timeline and the presentation of its target are ONE transition
 * of the real Store, taken under the page that the command holds, not two dispatches with a pending selector between them. Nothing
 * calls it yet; these tests are its qualification. Real Store, real page scope, real editor authority; the compositor is the one
 * port replaced, because what it returns is the input of the commit and not its subject.
 */
import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap, createMockOffscreenCanvas } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_OPACITY_ACTION,
} from '../../util/constants.ts';
import * as durableCompositor from '../durable-compositor.ts';
import { DurableCompositionRefusal, type DurableComposite } from '../durable-compositor.ts';
import { submitOwnWrite, type EditorAuthority, type EditorOperation } from '../editor-authority.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import * as historyAdapter from '../history-adapter.ts';
import { HistoryReplayEntryError } from '../history-replay.ts';
import { MissingInsertionAnchorError } from '../layer-utils.ts';
import { RasterFrameMismatchError } from '../raster-frame.ts';
import type { DocumentFrame } from '../document-frame.ts';
import { deriveSetDocumentFrameEntry, deriveSetLayerPropertiesEntry } from '../history-adapter.ts';
import type { HistoryItem } from '../history-types.ts';
import type { BitmapSource } from '../general-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { MaterializedLayer } from '../materialization.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import { createHistoryPaint } from '../history-paint-host.ts';
import {
  StoreProvider,
  useStore,
  type HistoryPlan,
  type HistoryPlanCommit,
  type HistoryPlanOutcome,
  type PublicAction,
  type StoreData,
  type StoreDispatch,
} from '../StoreContext.tsx';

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

/** The one port of the replay the Store calls: it delegates to the real builder, and records what it was asked, or fails or reports on demand. */
const replayProbe = vi.hoisted(() => ({
  calls: [] as { accepted: unknown; entries: unknown; targetIndex: number; switched: boolean; dpr: number }[],
  fail: undefined as unknown,
  diagnostics: undefined as unknown,
  /** Runs once the real replay has been made, before the Store goes on: what happens between the replay and the drawing. */
  after: undefined as ((built: { updates: { layers: LayersRecord } }) => void) | undefined,
  /** The replays that were made, in order, as the real builder returned them. */
  builds: [] as { updates: { layers: LayersRecord }; releaseUnheld: (holders: readonly Layer[]) => void }[],
  /** Stands in for the replay's give-back, which the real one then does not run: it is asked what the Store says is held. */
  giveBack: undefined as ((holders: readonly Layer[]) => void) | undefined,
}));
vi.mock('../history-replay-build.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-replay-build.ts')>();
  return {
    ...actual,
    buildHistoryReplay: (input: Parameters<typeof actual.buildHistoryReplay>[0]) => {
      replayProbe.calls.push(input);
      if (replayProbe.fail !== undefined) throw replayProbe.fail;
      const real = actual.buildHistoryReplay(input);
      replayProbe.builds.push(real);
      replayProbe.after?.(real);
      const built = replayProbe.giveBack ? { ...real, releaseUnheld: replayProbe.giveBack } : real;
      return replayProbe.diagnostics ? { ...built, diagnostics: replayProbe.diagnostics as never } : built;
    },
  };
});

const layerId = 'layer-1';
const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };
const cropped = { x: 20, y: 10, width: 200, height: 150 };
const pos = { x: 0, y: 0, width: 100, height: 80 };

const secondLayerId = 'layer-2';

function layer(id: string = layerId, order = 0): Layer {
  return {
    ...createMockLayer({ id, pos, order }),
    bitmap: createMockImageBitmap(pos.width, pos.height),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
  };
}

function baseline(layers: LayersRecord): HistoryItem {
  return {
    id: 'baseline',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId,
    documentSource: { layers, size, frame },
  };
}

type Mounted = {
  store: () => StoreData;
  /** The Store as the last render saw it: the one whose methods are current. */
  rendered: () => ReturnType<typeof useStore>[0];
  /** The selector source of every render of the Store's consumers, in order. */
  renders: string[];
  dispatch: StoreDispatch;
  authority: EditorAuthority;
  unmount: () => void;
};

/** A mounted real Store with one document open and one accepted crop (the cursor is on it), and the editor authority its provider created. */
function mountOpen(
  documentId = 'plan-doc',
  layerIds: readonly string[] = [layerId],
  /** Layers the document made after it was opened (a replay of the rows makes a canvas for each); the others are in the opening row. */
  madeAfter: readonly string[] = [],
  /** Layers the accepted state keeps as deleted. */
  deleted: LayersRecord = {}
): Mounted {
  const before = created.authorities.length;
  const ref: { current: ReturnType<typeof useStore> | null } = { current: null };
  const renders: string[] = [];
  const Probe = () => {
    const [store, dispatch] = useStore();
    renders.push(store.renderSelector.source);
    useEffect(() => {
      ref.current = [store, dispatch];
    }, [store, dispatch]);
    return null;
  };
  const { unmount } = render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  const layers: LayersRecord = Object.fromEntries(layerIds.map((id, order) => [id, layer(id, order)]));
  const opened: LayersRecord = Object.fromEntries(Object.entries(layers).filter(([id]) => !madeAfter.includes(id)));
  const madeRows: HistoryItem[] = [
    ...madeAfter.map((id): HistoryItem => ({
      id: `${documentId}-new-${id}`,
      actionName: NEW_LAYER_ACTION,
      layerId: id,
      layerSource: layers[id].source,
    })),
  ];
  act(() => {
    ref.current![1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [baseline(opened), ...madeRows],
        historyIndex: madeRows.length,
        updates: { layers, deletedLayers: deleted, totalSize: size, documentFrame: frame },
      },
    });
  });
  const crop: HistoryItem = {
    id: `${documentId}-crop`,
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: frame, nextFrame: cropped },
  };
  act(() => {
    ref.current![1]({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { documentFrame: cropped, totalSize: { width: cropped.width, height: cropped.height } },
        historyItem: crop,
        durableEntry: deriveSetDocumentFrameEntry(crop, frame),
      },
    });
  });
  return {
    store: () => ref.current![0].getCurrentState(),
    rendered: () => ref.current![0],
    renders,
    dispatch: (action) => act(() => ref.current![1](action)),
    authority: created.authorities[before] as EditorAuthority,
    unmount,
  };
}

/** What the compositor hands over for each layer, and the spies on who gives what back. `bitmap` is the first layer's. */
function composed(layerIds: readonly string[] = [layerId]) {
  const releaseLease = vi.fn();
  const releaseDetached = vi.fn();
  const releaseComposite = vi.fn();
  const bitmaps = layerIds.map(() => createMockImageBitmap(pos.width, pos.height));
  const layers: Record<string, MaterializedLayer> = Object.fromEntries(
    layerIds.map((id, at) => [
      id,
      {
        layerId: id,
        bitmap: bitmaps[at],
        bounds: pos,
        visible: true,
        opacity: 1,
        blendMode: 'source-over',
        lease: {
          key: `lease-${Math.random()}`,
          bitmap: bitmaps[at],
          byteSize: pos.width * pos.height * 4,
          metadata: pos,
          release: releaseLease,
        },
      } satisfies MaterializedLayer,
    ])
  );
  const bitmap = bitmaps[0];
  const takeLayers = vi.fn(() => ({ layers, release: releaseDetached }));
  const composite: DurableComposite = { bitmap, frame, layers, takeLayers, release: releaseComposite };
  return { composite, bitmap, bitmaps, releaseLease, releaseDetached, releaseComposite, takeLayers };
}

function hold(mounted: Mounted, label = 'undo'): EditorOperation {
  const result = mounted.authority.holdOperation(label);
  if (!('held' in result)) throw new Error(`the operation was refused: ${result.refused}`);
  return result.held;
}

/** A write the command itself makes on its own page while a plan is being composed: the accepted history moves on. */
function ownEdit(mounted: Mounted, operation: EditorOperation) {
  const next = { x: 30, y: 20, width: 100, height: 60 };
  const item: HistoryItem = {
    id: `${mounted.store().documentId}-crop-2`,
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: cropped, nextFrame: next },
  };
  const action = {
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { documentFrame: next, totalSize: { width: next.width, height: next.height } },
      historyItem: item,
      durableEntry: deriveSetDocumentFrameEntry(item, cropped),
    },
  } as const;
  expect(submitOwnWrite(operation, action), 'the command may write on its own page').toBe(true);
  mounted.dispatch(action);
}

/** The page says a release callback is running until `finish` is called, which is what the accepting dispatch does to its own follow-up. */
function insideRelease() {
  let ended: (() => void) | undefined;
  const running = vi.spyOn(pageView(), 'releaseExecuting').mockReturnValue(true);
  vi.spyOn(pageView(), 'watchReleaseEnd').mockImplementation((callback) => {
    ended = callback;
    return () => undefined;
  });
  return () => {
    running.mockReturnValue(false);
    ended?.();
  };
}

/**
 * Memory an earlier command owes, as the page knows it: a real retirement receipt whose attempt does not succeed until `settle` says
 * so. Not a stubbed answer: the page's own ledger of outstanding receipts is what the Store asks.
 */
/** An error whose cause is itself: walking its causes until there are none would never end. */
function selfReferential(): Error {
  const error = new Error('a cause that is itself');
  (error as { cause?: unknown }).cause = error;
  return error;
}

/** What a test that failed before it settled its debt leaves to be forgiven, so that the failure does not spread to the tests after it. */
const forgiven: (() => void)[] = [];

function oweMemory() {
  let settled = false;
  forgiven.push(() => {
    settled = true;
  });
  pageView().retire({ receipt: 'an earlier command' }, () => settled);
  expect(pageView().hasUnsettledMemory(), 'the page owes memory').toBe(true);
  return {
    settle() {
      settled = true;
      pageView().retryUnsettledMemory();
      expect(pageView().hasUnsettledMemory(), 'the debt is settled').toBe(false);
    },
  };
}

/** Makes the next durable conversion fail, as an unreadable row does: the sidecar is then withheld and the timeline is published through the legacy layers. */
function unreadableRow() {
  return vi.spyOn(historyAdapter, 'convertLegacyHistorySafely').mockImplementationOnce(() => {
    throw new Error('unreadable row');
  });
}

/** A plan to a row of the accepted history, made against the Store as it is now. The replay is the Store's own: the plan carries none. */
function planTo(mounted: Mounted, cursor: number, extra: Partial<HistoryPlan> = {}): HistoryPlan {
  const state = mounted.store();
  return {
    base: state,
    request: { kind: 'jump', historyId: state.history[cursor].id },
    ...extra,
  };
}

async function publish(
  mounted: Mounted,
  plan: HistoryPlan,
  operation: EditorOperation,
  paint: (layers: LayersRecord, frame: DocumentFrame) => boolean = () => true
): Promise<HistoryPlanOutcome> {
  let outcome: HistoryPlanOutcome | undefined;
  await act(async () => {
    outcome = await mounted.rendered().publishHistoryPlan(plan, operation, paint);
    await Promise.resolve();
  });
  return outcome!;
}

/**
 * A command is one offer, whatever the offer came to: the intent a refusal (a debt, a failed replay, a drawing that left memory owing)
 * ended is not offered again under the same owner. The same operation is refused before any producer starts, and is then released; a
 * fresh command has an operation of its own.
 */
async function expectEnded(mounted: Mounted, operation: EditorOperation) {
  const replays = replayProbe.calls.length;
  expect(
    await publish(
      mounted,
      planTo(mounted, 0),
      operation,
      vi.fn(() => true)
    )
  ).toEqual({
    status: 'refused',
    reason: 'operation',
  });
  expect(replayProbe.calls, 'the second offer started nothing').toHaveLength(replays);
  operation.release();
}

/**
 * What the two writes of today leave for a replay to the first row, from a scratch Store that runs them one after the other: the
 * navigation's replay and then the publisher's presentation, over the same composite.
 */
async function twoWrites(made: ReturnType<typeof composed>) {
  vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
  const scratch = mountOpen();
  const entries = scratch.store().history;
  act(() => {
    scratch.dispatch({
      type: 'APPLY_HISTORY_REPLAY',
      payload: {
        updates: { documentFrame: frame, totalSize: size },
        timeline: { entries, cursor: 0, branchRevision: scratch.store().branchRevision },
      },
    });
  });
  let outcome: unknown;
  await act(async () => {
    outcome = await scratch.rendered().publishDurableNavigationPresentation();
    await Promise.resolve();
  });
  expect((outcome as { status: string }).status, 'the reference run composes').toBe('durable');
  const presented = scratch.store();
  scratch.unmount();
  cleanup();
  resetOpenPhysicalScopeForTests();
  created.authorities.length = 0;
  vi.restoreAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  return presented;
}

const observed = (state: StoreData) => ({
  history: state.history.map(({ id }) => id),
  historyIndex: state.historyIndex,
  branchRevision: state.branchRevision,
  documentRevision: state.documentRevision,
  durableDocument: state.durableDocument,
  durableStatus: state.durableStatus,
  durableDiagnostics: state.durableDiagnostics,
  durablePresentation: state.durablePresentation,
  // The projection holds the composed bitmaps, which are different mock objects in each run: its layers by name.
  durableRenderProjection: state.durableRenderProjection && {
    ...state.durableRenderProjection,
    layers: Object.keys(state.durableRenderProjection.layers),
  },
  renderSelector: state.renderSelector,
  layers: state.layers,
  hasUnsavedChanges: state.hasUnsavedChanges,
  documentFrame: state.documentFrame,
  totalSize: state.totalSize,
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  replayProbe.calls.length = 0;
  replayProbe.fail = undefined;
  replayProbe.diagnostics = undefined;
  replayProbe.after = undefined;
  replayProbe.builds.length = 0;
  replayProbe.giveBack = undefined;
});

afterEach(() => {
  cleanup();
  for (const forgive of forgiven.splice(0)) forgive();
  // A global a test stubbed (the display ratio, the bitmap decoder) is the next test's own again.
  vi.unstubAllGlobals();
  for (let i = 0; i < 3 && pageView().hasUnsettledMemory(); i++) pageView().retryUnsettledMemory();
  vi.restoreAllMocks();
  resetOpenPhysicalScopeForTests();
  created.authorities.length = 0;
});

describe('a plan with a durable presentation', () => {
  it('leaves what the replay write and the presentation write leave one after the other, composed under the operation’s own owner', async () => {
    const reference = await twoWrites(composed());
    expect(reference.durablePresentation.status, 'the reference run did publish a durable presentation').toBe(
      'durable'
    );

    const made = composed();
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const paint = vi.fn((_layers: LayersRecord, _frame: DocumentFrame) => true);
    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);

    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    // The composed layer is a different object in each run; everything else is the same state.
    const { layers: got, ...rest } = observed(mounted.store());
    const { layers: want, ...wanted } = observed(reference);
    expect(rest.renderSelector.source).toBe('durable');
    for (const key of Object.keys(rest) as (keyof typeof rest)[]) expect(rest[key], String(key)).toEqual(wanted[key]);
    expect(rest).toEqual(wanted);
    expect(Object.keys(got)).toEqual(Object.keys(want));
    expect(got[layerId].tmpCanvas).toBe(made.bitmap);
    expect(compose.mock.calls[0][1].operationOwner, 'a child of the operation, not a hold of its own').toBe(
      operation.owner
    );
    expect(compose.mock.calls[0][1]).toMatchObject({
      documentId: mounted.store().documentId,
      operationSetRevision: mounted.store().durableDocument?.durableRevision,
    });
    expect(paint).toHaveBeenCalledTimes(1);
    expect(paint.mock.calls[0]?.[0], 'drawn with the layers the Store published, as a detached view of them').toEqual(
      mounted.store().layers
    );
    expect(paint.mock.calls[0]?.[0]).not.toBe(mounted.store().layers);
    expect(paint.mock.calls[0]?.[1], 'and the frame it published').toEqual(mounted.store().documentFrame);
    expect(made.releaseDetached, 'the composed bitmaps went to the scope, not back').not.toHaveBeenCalled();
    expect(made.releaseComposite).toHaveBeenCalledTimes(1);
    expect(made.releaseLease, 'the lease is the scope\u2019s now, and is not given back').not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
    expect(made.releaseLease, 'the scope gives it back when the document goes').toHaveBeenCalledTimes(1);
  });

  it('is never rendered with the selector pending: the first state React sees after it is already resolved', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const rendered = mounted.renders.length;
    await publish(mounted, planTo(mounted, 0), operation);
    const after = mounted.renders.slice(rendered);
    expect(after.length).toBeGreaterThan(0);
    expect(after).not.toContain('pending');
    expect(after.at(-1)).toBe('durable');
    operation.release();
    mounted.unmount();
  });

  it('replaces the layers with the replay\u2019s own, as a navigation does: a promotion that landed meanwhile is given back, not kept', async () => {
    const made = composed();
    const promotedBitmap = createMockImageBitmap(pos.width, pos.height);
    const closed = vi.spyOn(promotedBitmap as unknown as { close: () => void }, 'close');
    vi.stubGlobal('createImageBitmap', async () => promotedBitmap);
    const mounted = mountOpen();
    const staged = createMockOffscreenCanvas(pos.width, pos.height) as unknown as BitmapSource;
    act(() => {
      mounted.rendered().publishRuntimePresentation({
        ...mounted.store().layers,
        [layerId]: { ...mounted.store().layers[layerId], tmpCanvas: staged },
      });
    });
    const operation = hold(mounted);
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
      mounted.rendered().promoteLayerPresentation({ layerId, canvas: staged });
      for (let tick = 0; tick < 10; tick++) await Promise.resolve();
      return made.composite;
    });
    // The opening row holds the layer as it was opened: the replay of the first row shows it, with the bitmap it holds.
    const opened = mounted.store().history[0].documentSource!.layers[layerId].bitmap;
    const outcome = await publish(mounted, planTo(mounted, 0), operation);
    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    expect(mounted.store().layers[layerId].bitmap, 'the replay\u2019s layers are the published ones').toBe(opened);
    expect(closed, 'the promoted bitmap nothing shows any more is retired after the commit').toHaveBeenCalledTimes(1);
    operation.release();
    mounted.unmount();
  });
});

describe('a plan over layers the accepted state has moved past', () => {
  it('lays the presentation over the replay’s own layers: the first row shows the layer as it was, not as the accepted state has it now', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const dim: HistoryItem = {
      id: 'plan-doc-dim',
      actionName: SET_LAYER_OPACITY_ACTION,
      layerId,
      args: { opacity: 0.5 },
    };
    mounted.dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { layers: { [layerId]: { ...mounted.store().layers[layerId], opacity: 0.5 } } },
        historyItem: dim,
        durableEntry: deriveSetLayerPropertiesEntry(dim)!,
      },
    });
    expect(mounted.store().layers[layerId].opacity, 'the accepted layer is dimmed').toBe(0.5);
    const operation = hold(mounted);
    expect(await publish(mounted, planTo(mounted, 0), operation)).toEqual({
      status: 'published',
      presentation: 'durable',
    });
    for (const state of [mounted.store(), mounted.rendered()]) {
      expect(state.historyIndex).toBe(0);
      expect(state.layers[layerId].opacity, 'the row before the dimming shows the layer undimmed').toBe(1);
    }
    operation.release();
    mounted.unmount();
  });
});

describe('a plan that is asked for from inside a release phase', () => {
  it('starts no native work until the phase has ended, and publishes then', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const finish = insideRelease();
    const pending = mounted.rendered().publishHistoryPlan(planTo(mounted, 0), operation, () => true);
    for (let tick = 0; tick < 5; tick++) await Promise.resolve();
    expect(compose, 'nothing is composed while a release callback runs').not.toHaveBeenCalled();
    finish();
    let outcome: HistoryPlanOutcome | undefined;
    await act(async () => {
      outcome = await pending;
    });
    expect(compose).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    operation.release();
    mounted.unmount();
  });

  it('waits as well when nothing is composed: a plan that is published in the same tick is not refused for the phase', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const finish = insideRelease();
    unreadableRow();
    const pending = mounted.rendered().publishHistoryPlan(planTo(mounted, 0), operation, () => true);
    for (let tick = 0; tick < 5; tick++) await Promise.resolve();
    expect(mounted.store(), 'nothing is asked of the Store during the phase').toBe(before);
    finish();
    let outcome: HistoryPlanOutcome | undefined;
    await act(async () => {
      outcome = await pending;
    });
    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    operation.release();
    mounted.unmount();
  });

  it('judges again when the phase has ended: a command that ended meanwhile composes nothing', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const finish = insideRelease();
    const pending = mounted.rendered().publishHistoryPlan(planTo(mounted, 0), operation, () => true);
    for (let tick = 0; tick < 5; tick++) await Promise.resolve();
    operation.release();
    finish();
    let outcome: HistoryPlanOutcome | undefined;
    await act(async () => {
      outcome = await pending;
    });
    expect(outcome).toEqual({ status: 'refused', reason: 'operation' });
    expect(compose).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    mounted.unmount();
  });
});

describe('a plan whose presentation is the legacy layers', () => {
  it('is published in the same tick when the document is gated, with the reason recorded and nothing composed', async () => {
    const made = composed();
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const paint = vi.fn(() => true);
    // The crop row is the accepted one, so the plan to it is gated: its frame parity is unproven.
    const first = hold(mounted);
    await publish(mounted, planTo(mounted, 0), first);
    first.release();
    expect(compose).toHaveBeenCalledTimes(1);

    const second = hold(mounted, 'redo');
    const outcome = await publish(mounted, planTo(mounted, 1), second, paint);
    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    expect(compose, 'no second composition for a gated document').toHaveBeenCalledTimes(1);
    expect(mounted.store().durablePresentation).toMatchObject({
      status: 'legacy-fallback',
      reason: 'frame-parity-unproven',
    });
    expect(mounted.store().renderSelector.source).toBe('legacy');
    expect(mounted.store().historyIndex).toBe(1);
    expect(paint).toHaveBeenCalledTimes(1);
    second.release();
    mounted.unmount();
  });

  it('is published with the sidecar withheld when the durable conversion has an error of its own, and nothing is composed', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const mounted = mountOpen();
    const operation = hold(mounted);
    const paint = vi.fn(() => true);
    unreadableRow();
    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    expect(compose).not.toHaveBeenCalled();
    expect(mounted.store().durableStatus).not.toBe('current');
    expect(mounted.store().durableDocument).toBeNull();
    expect(mounted.store().renderSelector.source).toBe('legacy');
    expect(mounted.store().historyIndex).toBe(0);
    expect(paint).toHaveBeenCalledTimes(1);
    operation.release();
    mounted.unmount();
  });

  it('publishes the timeline through the legacy layers when the compositor refuses, with its reason', async () => {
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockRejectedValue(
      new DurableCompositionRefusal('layer-coverage', 'a layer was not covered')
    );
    const mounted = mountOpen();
    const operation = hold(mounted);
    const paint = vi.fn(() => true);
    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    expect(mounted.store().durablePresentation).toMatchObject({ status: 'legacy-fallback', reason: 'layer-coverage' });
    expect(mounted.store().durableRenderProjection).toBeNull();
    expect(mounted.store().historyIndex).toBe(0);
    expect(paint).toHaveBeenCalledTimes(1);
    operation.release();
    mounted.unmount();
  });

  it('publishes through the legacy layers, with the error as the reason, when the composition fails for a reason of its own', async () => {
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockRejectedValue(new Error('out of memory'));
    const mounted = mountOpen();
    const operation = hold(mounted);
    const outcome = await publish(mounted, planTo(mounted, 0), operation);
    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    expect(mounted.store().durablePresentation).toMatchObject({
      status: 'legacy-fallback',
      reason: 'materialization-refused',
      detail: 'out of memory',
    });
    operation.release();
    mounted.unmount();
  });

  it('gives back what it took over, once, when the layers it composed are not renderer-identical', async () => {
    const made = composed();
    (made.composite.layers as Record<string, MaterializedLayer>)[layerId] = {
      ...made.composite.layers[layerId],
      bounds: { ...pos, width: pos.width + 50 },
    };
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const paint = vi.fn(() => true);
    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    expect(mounted.store().durablePresentation).toMatchObject({ status: 'legacy-fallback' });
    expect(made.takeLayers).toHaveBeenCalledTimes(1);
    expect(made.releaseDetached, 'what it had taken over').toHaveBeenCalledTimes(1);
    expect(made.releaseComposite).toHaveBeenCalledTimes(1);
    expect(mounted.store().layers[layerId].tmpCanvas, 'the refused bitmap is not shown').not.toBe(made.bitmap);
    operation.release();
    mounted.unmount();
  });

  it('is refused while an earlier command owes memory, before any replay, conversion or drawing: the legacy presentation is no exception', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const convert = vi.spyOn(historyAdapter, 'convertLegacyHistorySafely');
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const owed = oweMemory();
    convert.mockClear();
    const paint = vi.fn(() => true);
    expect(await publish(mounted, planTo(mounted, 0), operation, paint)).toEqual({
      status: 'refused',
      reason: 'memory',
    });
    expect(replayProbe.calls, 'no private replay').toHaveLength(0);
    expect(convert).not.toHaveBeenCalled();
    expect(compose).not.toHaveBeenCalled();
    expect(paint).not.toHaveBeenCalled();
    expect(mounted.store(), 'the accepted document is as it was').toBe(before);
    expect(pageView().hasUnsettledMemory(), 'and the debt is still held').toBe(true);
    // The intent this refusal ended is not offered again under the same owner; a fresh command is published.
    await expectEnded(mounted, operation);
    owed.settle();
    unreadableRow();
    const fresh = hold(mounted);
    expect(await publish(mounted, planTo(mounted, 0), fresh)).toEqual({
      status: 'published',
      presentation: 'legacy',
    });
    fresh.release();
    mounted.unmount();
  });

  it('is refused when the debt appears between the replay and the drawing: nothing is converted, composed or drawn, and the replay made is dropped', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const convert = vi.spyOn(historyAdapter, 'convertLegacyHistorySafely');
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    convert.mockClear();
    let owed: ReturnType<typeof oweMemory> | undefined;
    replayProbe.after = () => {
      owed = oweMemory();
    };
    unreadableRow();
    const paint = vi.fn(() => true);
    expect(await publish(mounted, planTo(mounted, 0), operation, paint)).toEqual({
      status: 'refused',
      reason: 'memory',
    });
    expect(replayProbe.calls).toHaveLength(1);
    expect(convert, 'the conversion registers assets of its own: not begun').not.toHaveBeenCalled();
    expect(compose).not.toHaveBeenCalled();
    expect(paint, 'not drawn: the drawing allocates').not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    // The intent this refusal ended is not offered again under the same owner; a fresh command is published.
    await expectEnded(mounted, operation);
    replayProbe.after = undefined;
    owed!.settle();
    unreadableRow();
    const fresh = hold(mounted);
    expect(await publish(mounted, planTo(mounted, 0), fresh)).toEqual({
      status: 'published',
      presentation: 'legacy',
    });
    fresh.release();
    mounted.unmount();
  });

  it('is refused before any drawing when giving back a refused composition leaves a debt: the fallback to the legacy layers does not paint', async () => {
    // The composition is taken over and then found not renderer-identical, as in the test above; what it gives back leaves a real
    // retirement unsettled, which is the debt the legacy fallback must then meet before it draws.
    const made = composed();
    (made.composite.layers as Record<string, MaterializedLayer>)[layerId] = {
      ...made.composite.layers[layerId],
      bounds: { ...pos, width: pos.width + 50 },
    };
    let owed: ReturnType<typeof oweMemory> | undefined;
    made.releaseDetached.mockImplementation(() => {
      owed = oweMemory();
    });
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const paint = vi.fn(() => true);
    expect(await publish(mounted, planTo(mounted, 0), operation, paint)).toEqual({
      status: 'refused',
      reason: 'memory',
    });
    expect(made.releaseDetached, 'what it had taken over was given back').toHaveBeenCalledTimes(1);
    expect(made.releaseComposite).toHaveBeenCalledTimes(1);
    expect(paint, 'the canvas in front of the user is not touched').not.toHaveBeenCalled();
    expect(mounted.store(), 'the accepted state, and with it the backing it shows, is as it was').toBe(before);
    expect(pageView().hasUnsettledMemory(), 'the debt the give-back left is still held').toBe(true);
    // The intent this refusal ended is not offered again under the same owner; once the debt is settled a fresh command publishes
    // through the legacy layers.
    await expectEnded(mounted, operation);
    expect(paint, 'and the second offer drew nothing').not.toHaveBeenCalled();
    made.releaseDetached.mockImplementation(() => undefined);
    owed!.settle();
    const fresh = hold(mounted);
    expect(await publish(mounted, planTo(mounted, 0), fresh, paint)).toEqual({
      status: 'published',
      presentation: 'legacy',
    });
    expect(paint).toHaveBeenCalledTimes(1);
    fresh.release();
    mounted.unmount();
  });

  it('is refused when the drawing leaves a debt, with no bitmap of its own to transfer: it has drawn, so the host restores, and nothing is installed', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    let owed: ReturnType<typeof oweMemory> | undefined;
    const paint = vi.fn(() => {
      owed = oweMemory();
      return true;
    });
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, 0), operation, paint)).toEqual({
      status: 'refused',
      reason: 'memory',
    });
    expect(paint, 'it has drawn').toHaveBeenCalledTimes(1);
    expect(mounted.store(), 'nothing is installed').toBe(before);
    expect(pageView().hasUnsettledMemory(), 'the debt the drawing left is still held').toBe(true);
    // The intent this refusal ended is not offered again under the same owner; a fresh command is published.
    await expectEnded(mounted, operation);
    owed!.settle();
    unreadableRow();
    const fresh = hold(mounted);
    expect(await publish(mounted, planTo(mounted, 0), fresh)).toEqual({
      status: 'published',
      presentation: 'legacy',
    });
    fresh.release();
    mounted.unmount();
  });
});

describe('a plan whose replay ended the command, or whose request is read twice', () => {
  it('is refused when the replay ended the operation: nothing is converted, composed or drawn', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const convert = vi.spyOn(historyAdapter, 'convertLegacyHistorySafely');
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    convert.mockClear();
    replayProbe.after = () => operation.release();
    const paint = vi.fn(() => true);
    expect(await publish(mounted, planTo(mounted, 0), operation, paint)).toEqual({
      status: 'refused',
      reason: 'operation',
    });
    expect(replayProbe.calls).toHaveLength(1);
    expect(convert).not.toHaveBeenCalled();
    expect(compose).not.toHaveBeenCalled();
    expect(paint).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    mounted.unmount();
  });

  /** A request whose kind answers differently each time it is read: what is judged must be what is used. */
  const drifting = (answers: string[], historyId: string) => {
    let reads = 0;
    let idReads = 0;
    const request = {
      get kind() {
        const answer = answers[Math.min(reads, answers.length - 1)];
        reads += 1;
        return answer;
      },
      get historyId() {
        idReads += 1;
        return historyId;
      },
    };
    return { request: request as unknown as HistoryPlan['request'], reads: () => reads, idReads: () => idReads };
  };

  it.each([
    ['a toggle on the second read', ['jump', 'toggle']],
    ['a kind that is no kind on the second read', ['jump', 'bogus']],
  ])('uses the kind it judged, once, when the request gives %s: a jump is not a toggle', async (_name, answers) => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const accepted = mounted.store();
    unreadableRow();
    const { request, reads, idReads } = drifting(answers, accepted.history[0].id);
    expect(await publish(mounted, planTo(mounted, 0, { request }), operation)).toEqual({
      status: 'published',
      presentation: 'legacy',
    });
    expect(reads(), 'read once').toBe(1);
    expect(idReads(), 'the row too').toBe(1);
    const [call] = replayProbe.calls;
    expect(call.switched, 'not compared as a switch').toBe(false);
    expect(call.targetIndex).toBe(0);
    expect((call.entries as HistoryItem[]).some((row) => row.disabled)).toBe(false);
    operation.release();
    mounted.unmount();
  });

  it('refuses a toggle of the opening row that the request later calls a jump: the baseline is not disabled on a second look', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const accepted = mounted.store();
    const { request, reads } = drifting(['toggle', 'jump'], accepted.history[0].id);
    expect(await publish(mounted, planTo(mounted, 0, { request }), operation)).toEqual({
      status: 'refused',
      reason: 'incoherent',
    });
    expect(reads()).toBe(1);
    expect(replayProbe.calls).toHaveLength(0);
    operation.release();
    mounted.unmount();
  });

  it('refuses a kind that is no kind on the first read, whatever it says afterwards', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const { request } = drifting(['bogus', 'jump'], mounted.store().history[0].id);
    expect(await publish(mounted, planTo(mounted, 0, { request }), operation)).toEqual({
      status: 'refused',
      reason: 'incoherent',
    });
    operation.release();
    mounted.unmount();
  });
});

describe('a plan that is refused', () => {
  /** Everything a refusal must leave as it found it, and everything it must give back. */
  async function refusedRun(
    run: (
      mounted: Mounted,
      operation: EditorOperation,
      made: ReturnType<typeof composed>
    ) => Promise<{ outcome: HistoryPlanOutcome; paint: ReturnType<typeof vi.fn> }>
  ) {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const { outcome, paint } = await run(mounted, operation, made);
    expect(mounted.store(), 'the accepted state is the same object').toBe(before);
    expect(mounted.store().renderSelector.source).not.toBe('pending');
    operation.release();
    mounted.unmount();
    return { outcome, paint, made };
  }

  it('when the canvas cannot be drawn: nothing is installed, and the composed bitmaps are given back', async () => {
    const { outcome, paint, made } = await refusedRun(async (mounted, operation) => {
      const drawn = vi.fn(() => false);
      return { outcome: await publish(mounted, planTo(mounted, 0), operation, drawn), paint: drawn };
    });
    expect(outcome).toEqual({ status: 'refused', reason: 'paint' });
    expect(paint).toHaveBeenCalledTimes(1);
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    expect(made.releaseComposite).toHaveBeenCalledTimes(1);
  });

  it('when drawing throws: the same, and it is reported', async () => {
    const { outcome, made } = await refusedRun(async (mounted, operation) => {
      const drawn = vi.fn(() => {
        throw new Error('canvas lost');
      });
      return { outcome: await publish(mounted, planTo(mounted, 0), operation, drawn), paint: drawn };
    });
    expect(outcome).toEqual({ status: 'refused', reason: 'paint' });
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('draw the plan'), expect.any(Error));
  });

  it('when the command ended while it composed: nothing is published, nothing is painted, everything is given back', async () => {
    const { outcome, paint, made } = await refusedRun(async (mounted, operation, run) => {
      vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
        operation.release();
        return run.composite;
      });
      const drawn = vi.fn(() => true);
      return { outcome: await publish(mounted, planTo(mounted, 0), operation, drawn), paint: drawn };
    });
    expect(outcome).toEqual({ status: 'refused', reason: 'operation' });
    expect(paint).not.toHaveBeenCalled();
    expect(made.takeLayers, 'nothing of the composition is taken over once the command is over').not.toHaveBeenCalled();
    expect(made.releaseComposite).toHaveBeenCalledTimes(1);
  });

  it('when the compositor gives up because the command ended: the command ends, it is not a fallback publication', async () => {
    const { outcome, paint } = await refusedRun(async (mounted, operation) => {
      vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
        operation.release();
        throw new DOMException('Durable composition operation revoked', 'AbortError');
      });
      const drawn = vi.fn(() => true);
      return { outcome: await publish(mounted, planTo(mounted, 0), operation, drawn), paint: drawn };
    });
    expect(outcome).toEqual({ status: 'refused', reason: 'operation' });
    expect(paint).not.toHaveBeenCalled();
  });

  it.each([
    ['memory an earlier command owes is left by it', true, 'memory'],
    ['the page can no longer take it for another reason', false, 'stale'],
  ] as const)(
    'when the compositor gives up with an AbortError because %s: the command ends, it is not a fallback publication',
    async (_name, debt, reason) => {
      const { outcome, paint } = await refusedRun(async (mounted, operation) => {
        vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
          if (debt) vi.spyOn(pageView(), 'hasUnsettledMemory').mockReturnValue(true);
          throw new DOMException('Durable composition operation revoked', 'AbortError');
        });
        const drawn = vi.fn(() => true);
        return { outcome: await publish(mounted, planTo(mounted, 0), operation, drawn), paint: drawn };
      });
      expect(outcome).toEqual({ status: 'refused', reason });
      expect(paint).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  );

  it('when a second publication is asked for on an operation that has one in flight, or had its one: it is refused at once, and the first stands', async () => {
    const made = composed();
    let resolve: (value: DurableComposite) => void = () => undefined;
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(
      () =>
        new Promise<DurableComposite>((done) => {
          resolve = done;
        })
    );
    const mounted = mountOpen();
    const operation = hold(mounted);
    const first = mounted.rendered().publishHistoryPlan(planTo(mounted, 0), operation, () => true);
    for (let tick = 0; tick < 5; tick++) await Promise.resolve();
    expect(compose).toHaveBeenCalledTimes(1);

    const second = await mounted.rendered().publishHistoryPlan(planTo(mounted, 0), operation, () => true);
    expect(second).toEqual({ status: 'refused', reason: 'operation' });
    expect(compose, 'no second composition was started').toHaveBeenCalledTimes(1);

    resolve(made.composite);
    let outcome: HistoryPlanOutcome | undefined;
    await act(async () => {
      outcome = await first;
    });
    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    const third = await publish(mounted, planTo(mounted, 1), operation);
    expect(third, 'one command is one publication: the first was its one').toEqual({
      status: 'refused',
      reason: 'operation',
    });
    expect(compose, 'and nothing was composed for the refused one').toHaveBeenCalledTimes(1);
    operation.release();
    mounted.unmount();
  });

  it('when a navigation of the provisional kind is asked for while a command holds the page: it gets no attempt', async () => {
    const mounted = mountOpen();
    const state = mounted.store();
    const operation = hold(mounted);
    expect(mounted.rendered().beginHistoryReplayPresentation(state.documentId, state.documentRevision)).toBe(0);
    operation.release();
    const attempt = mounted.rendered().beginHistoryReplayPresentation(state.documentId, state.documentRevision);
    expect(attempt, 'once the command is over it is its own again').toBeGreaterThan(0);
    mounted.rendered().cancelHistoryReplayPresentation(attempt);
    mounted.unmount();
  });

  it('when the drawing took the Store down: nothing is installed, and the bitmaps go back', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const drawn = vi.fn(() => {
      mounted.unmount();
      return true;
    });
    const outcome = await publish(mounted, planTo(mounted, 0), operation, drawn);
    expect(outcome).toEqual({ status: 'refused', reason: 'operation' });
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
  });

  it('when the drawing ended the command: nothing is installed, and the bitmaps go back', async () => {
    const { outcome, made } = await refusedRun(async (mounted, operation) => {
      const drawn = vi.fn(() => {
        operation.release();
        return true;
      });
      return { outcome: await publish(mounted, planTo(mounted, 0), operation, drawn), paint: drawn };
    });
    expect(outcome).toEqual({ status: 'refused', reason: 'operation' });
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
  });

  it('when the accepted document is not the one the plan was made against: nothing is composed', async () => {
    const made = composed();
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const plan = planTo(mounted, 0);
    const outcome = await publish(
      mounted,
      { ...plan, base: { ...plan.base, history: [...plan.base.history] } },
      operation
    );
    expect(outcome).toEqual({ status: 'refused', reason: 'stale' });
    expect(compose).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.unmount();
  });

  it.each([
    ['documentId', 'another-document'],
    ['documentRevision', 99],
    ['branchRevision', 99],
    ['historyIndex', 0],
  ] as const)('when the plan was made for another %s: nothing is composed', async (field, value) => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const plan = planTo(mounted, 0);
    const outcome = await publish(mounted, { ...plan, base: { ...plan.base, [field]: value } }, operation);
    expect(outcome).toEqual({ status: 'refused', reason: 'stale' });
    expect(compose).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.unmount();
  });

  it('when the operation is not one this Store issued and holds ready: an ended one, and a genuine one of another Store', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const mounted = mountOpen('plan-own');
    const ended = hold(mounted);
    ended.release();
    const before = mounted.store();
    expect(await publish(mounted, planTo(mounted, 0), ended)).toEqual({ status: 'refused', reason: 'operation' });

    const other = mountOpen('plan-other');
    const foreign = hold(other);
    expect(await publish(mounted, planTo(mounted, 0), foreign)).toEqual({ status: 'refused', reason: 'operation' });
    foreign.release();
    expect(compose).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    other.unmount();
    mounted.unmount();
  });

  it('when the presentation is not the one of the timeline: refused whole, the timeline half is not kept', async () => {
    const projection = await import('../durable-render-projection.ts');
    const real = projection.projectDurableRender;
    vi.spyOn(projection, 'projectDurableRender').mockImplementation((...args) => ({
      ...real(...args),
      historyCursor: 99,
    }));
    const { outcome, paint, made } = await refusedRun(async (mounted, operation) => {
      const drawn = vi.fn(() => true);
      return { outcome: await publish(mounted, planTo(mounted, 0), operation, drawn), paint: drawn };
    });
    expect(outcome).toEqual({ status: 'refused', reason: 'incoherent' });
    expect(paint, 'drawn only for a state the Store accepts').not.toHaveBeenCalled();
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the composition resolves', 1, async (made: ReturnType<typeof composed>) => made.composite],
    [
      'the composition is refused',
      0,
      async () => {
        throw new DurableCompositionRefusal('layer-coverage', 'a layer was not covered');
      },
    ],
  ] as const)(
    'when the command\u2019s own write overtook it while it composed and %s: refused as stale, and the newer write is kept',
    async (_name, composites, result) => {
      const made = composed();
      const mounted = mountOpen();
      const operation = hold(mounted);
      let after: StoreData | undefined;
      vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
        ownEdit(mounted, operation);
        after = mounted.store();
        return result(made);
      });
      const paint = vi.fn(() => true);
      const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
      expect(after?.history, 'the command\u2019s own write did land').toHaveLength(3);
      expect(outcome).toEqual({ status: 'refused', reason: 'stale' });
      expect(mounted.store(), 'nothing of the plan overwrote it').toBe(after);
      expect(paint).not.toHaveBeenCalled();
      expect(made.takeLayers).not.toHaveBeenCalled();
      expect(made.releaseComposite).toHaveBeenCalledTimes(composites);
      operation.release();
      mounted.unmount();
    }
  );

  it('when the drawing itself wrote to the Store: that write is kept and the plan is refused as stale', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const paint = vi.fn(() => {
      mounted.dispatch({ type: 'SET_COLOR', payload: '#336699' });
      return true;
    });
    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
    expect(outcome).toEqual({ status: 'refused', reason: 'stale' });
    expect(mounted.store().color, 'the write the drawing made').toBe('#336699');
    expect(mounted.rendered().color, 'and React shows the same state').toBe('#336699');
    expect(mounted.store().historyIndex, 'the plan was not installed over it').toBe(1);
    expect(mounted.store().renderSelector.source).not.toBe('pending');
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    operation.release();
    mounted.unmount();
  });

  it('while a navigation of the provisional kind is still pending: its rollback anchor is not ours to retire', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const before = mounted.store();
    const attempt = mounted.rendered().beginHistoryReplayPresentation(before.documentId, before.documentRevision);
    expect(attempt).toBeGreaterThan(0);
    const operation = hold(mounted);
    const outcome = await publish(mounted, planTo(mounted, 0), operation);
    expect(outcome).toEqual({ status: 'refused', reason: 'stale' });
    expect(compose).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.rendered().cancelHistoryReplayPresentation(attempt);
    mounted.unmount();
  });

  it('when the replay of its own durable document cannot be made: refused as a conversion, nothing published', async () => {
    const replay = await import('../durable-replay.ts');
    vi.spyOn(replay, 'replayDurableAtCursor').mockImplementation(() => {
      throw new Error('cursor out of range');
    });
    const { outcome, paint } = await refusedRun(async (mounted, operation) => {
      const drawn = vi.fn(() => true);
      return { outcome: await publish(mounted, planTo(mounted, 0), operation, drawn), paint: drawn };
    });
    expect(outcome).toEqual({ status: 'refused', reason: 'conversion' });
    expect(paint).not.toHaveBeenCalled();
  });
});

describe('the durable conversion of a plan', () => {
  /** A settlement that the conversion of the plan defers, standing in for the asset registrations of a document that has some. */
  function deferred() {
    const real = historyAdapter.convertLegacyHistorySafely;
    const settlement = { commit: vi.fn(), rollback: vi.fn() };
    vi.spyOn(historyAdapter, 'convertLegacyHistorySafely').mockImplementation((history, options) => {
      const result = real(history, options);
      return options?.deferAssetSettlement ? { ...result, settlement: settlement as never } : result;
    });
    return settlement;
  }

  it('is settled against the document that was published', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const settlement = deferred();
    await publish(mounted, planTo(mounted, 0), operation);
    expect(settlement.commit).toHaveBeenCalledTimes(1);
    expect(settlement.commit.mock.calls[0][0]).toBe(mounted.store().durableDocument);
    expect(settlement.rollback).not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
  });

  it.each([
    [
      'the canvas cannot be drawn',
      async (mounted: Mounted, operation: EditorOperation) =>
        publish(mounted, planTo(mounted, 0), operation, () => false),
    ],
    [
      'the command is over before the composition returns',
      async (mounted: Mounted, operation: EditorOperation) => {
        vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
          operation.release();
          return composed().composite;
        });
        return publish(mounted, planTo(mounted, 0), operation);
      },
    ],
    [
      'the replay of the plan’s own document cannot be made',
      async (mounted: Mounted, operation: EditorOperation) => {
        vi.spyOn(await import('../durable-replay.ts'), 'replayDurableAtCursor').mockImplementation(() => {
          throw new Error('cursor out of range');
        });
        return publish(mounted, planTo(mounted, 0), operation);
      },
    ],
  ])('is rolled back, and nothing is kept, when %s', async (_name, run) => {
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const settlement = deferred();
    const outcome = await run(mounted, operation);
    expect(outcome.status).toBe('refused');
    expect(settlement.rollback).toHaveBeenCalledTimes(1);
    expect(settlement.commit).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.unmount();
  });

  it('is rolled back when the conversion cannot be read as a projection', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const real = historyAdapter.convertLegacyHistorySafely;
    const settlement = { commit: vi.fn(), rollback: vi.fn() };
    vi.spyOn(historyAdapter, 'convertLegacyHistorySafely').mockImplementation((history, options) => {
      const result = real(history, options);
      return options?.deferAssetSettlement
        ? { ...result, diagnostics: 42 as never, settlement: settlement as never }
        : result;
    });
    const outcome = await publish(mounted, planTo(mounted, 0), operation);
    expect(outcome).toEqual({ status: 'refused', reason: 'conversion' });
    expect(settlement.rollback).toHaveBeenCalledTimes(1);
    expect(settlement.commit).not.toHaveBeenCalled();
    expect(compose).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.unmount();
  });

  it('composes against the asset generation the conversion left, and the document\u2019s own revision', async () => {
    const registry = getAssetRegistry();
    vi.spyOn(registry, 'getDocumentGeneration').mockReturnValue(7);
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    await publish(mounted, planTo(mounted, 0), operation);
    expect(compose.mock.calls[0][1].baselineAssetGeneration).toBe(7);
    operation.release();
    mounted.unmount();
  });

  it('is refused whole when an earlier command still owes memory at the commit: nothing is installed, and the bitmaps go back', async () => {
    const made = composed();
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
      vi.spyOn(pageView(), 'hasUnsettledMemory').mockReturnValue(true);
      return made.composite;
    });
    const paint = vi.fn(() => true);
    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
    expect(outcome).toEqual({ status: 'refused', reason: 'memory' });
    expect(paint).not.toHaveBeenCalled();
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    expect(mounted.store()).toBe(before);
    vi.restoreAllMocks();
    operation.release();
    mounted.unmount();
  });
});

describe('the drawing is the host’s code: what it does is judged again before anything is transferred', () => {
  it('is shown a detached, frozen view of the layers: its writes are refused and the layers the Store installs are untouched', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    let shown: LayersRecord | undefined;
    const results: string[] = [];
    const paint = vi.fn((layers: LayersRecord) => {
      shown = layers;
      const drawn = layers[layerId]!;
      for (const write of [
        () => {
          drawn.pos.x = 999;
        },
        () => {
          drawn.opacity = 0;
        },
        () => {
          layers[layerId] = undefined as never;
        },
      ]) {
        try {
          write();
          results.push('written');
        } catch {
          results.push('refused');
        }
      }
      return true;
    });

    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);

    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    expect(results, 'the drawing could not write to a position, a property or the record').toEqual([
      'refused',
      'refused',
      'refused',
    ]);
    const installed = mounted.store().layers;
    expect(shown).not.toBe(installed);
    expect(Object.isFrozen(shown)).toBe(true);
    expect(shown).toEqual(installed);
    expect(installed[layerId]!.opacity).not.toBe(0);
    expect(installed[layerId]!.pos.x).not.toBe(999);
    expect(shown![layerId]!.tmpCanvas, 'the raster is the state\u2019s own, borrowed').toBe(
      installed[layerId]!.tmpCanvas
    );
    operation.release();
    mounted.unmount();
  });

  it('refuses when it left memory owing: nothing is installed or transferred, the bitmaps go back, and it has drawn (the host restores)', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const track = vi.spyOn(DocumentPresentationScope.prototype, 'trackPublishedLease');
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const paint = vi.fn(() => {
      vi.spyOn(pageView(), 'hasUnsettledMemory').mockReturnValue(true);
      return true;
    });
    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
    expect(outcome).toEqual({ status: 'refused', reason: 'memory' });
    expect(
      paint,
      'it did draw: the host redraws the accepted state while it still holds the page'
    ).toHaveBeenCalledTimes(1);
    expect(track).not.toHaveBeenCalled();
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    expect(mounted.store()).toBe(before);
    vi.restoreAllMocks();
    operation.release();
    mounted.unmount();
  });

  it('refuses when it let the SECOND backing retire (no debt owed), and no lease of the first was transferred (no partial claim)', async () => {
    const made = composed([layerId, secondLayerId]);
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const track = vi.spyOn(DocumentPresentationScope.prototype, 'trackPublishedLease');
    const mounted = mountOpen('plan-two', [layerId, secondLayerId]);
    const operation = hold(mounted);
    const before = mounted.store();
    const paint = vi.fn(() => {
      // A real retirement, settled at once: no debt is owed, but the scope will not take the backing any more. The scope's own
      // record, with no Store write.
      pageView().retire(made.bitmaps[1], () => true);
      return true;
    });
    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
    expect(outcome).toEqual({ status: 'refused', reason: 'memory' });
    expect(paint).toHaveBeenCalledTimes(1);
    expect(track, 'not even the first backing was claimed').not.toHaveBeenCalled();
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.unmount();
  });

  it('transfers every lease in the one block when nothing went wrong (the control)', async () => {
    const made = composed([layerId, secondLayerId]);
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const track = vi.spyOn(DocumentPresentationScope.prototype, 'trackPublishedLease');
    const mounted = mountOpen('plan-two-ok', [layerId, secondLayerId]);
    const operation = hold(mounted);
    const outcome = await publish(mounted, planTo(mounted, 0), operation);
    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    expect(track).toHaveBeenCalledTimes(2);
    operation.release();
    mounted.unmount();
  });
});

describe('a plan is a request, and the replay is the Store’s own: it is not the caller’s to write', () => {
  /** A plan whose objects are its own, so that a mutation through them cannot reach another test. */
  const ownPlan = (mounted: Mounted, cursor = 0): HistoryPlan => {
    const made = planTo(mounted, cursor);
    const { documentId, documentRevision, branchRevision, historyIndex, history } = made.base;
    return {
      base: { documentId, documentRevision, branchRevision, historyIndex, history },
      request: { ...made.request },
    };
  };
  /** Everything a caller could reach through what it handed over. */
  const tamper = (plan: HistoryPlan) => {
    const loose = plan as unknown as {
      base: { branchRevision: number; history: unknown };
      request: { historyId: string; kind: string };
    };
    loose.base.branchRevision = 99;
    loose.base.history = [];
    loose.request.historyId = 'elsewhere';
    loose.request.kind = 'toggle';
  };
  const unchanged = (mounted: Mounted, before: StoreData) => {
    for (const state of [mounted.store(), mounted.rendered()]) {
      expect(state.documentFrame).toEqual(frame);
      expect(state.totalSize).toEqual(size);
      expect(state.fileName).toBe(before.fileName);
      expect(state.activeLayerId).toBe(layerId);
      expect(state.historyIndex).toBe(0);
      expect(state.history.map(({ id }) => id)).toEqual(before.history.map(({ id }) => id));
      expect(state.history.some((item) => item.disabled)).toBe(false);
    }
  };

  it.each(['the composition', 'the drawing'] as const)(
    'is not changed by what the caller does to its own objects during %s',
    async (when) => {
      const made = composed();
      const mounted = mountOpen('plan-alias');
      const own = ownPlan(mounted);
      vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
        if (when === 'the composition') tamper(own);
        return made.composite;
      });
      const before = mounted.store();
      const operation = hold(mounted);
      const paint = vi.fn((_layers: LayersRecord, painted: DocumentFrame) => {
        if (when === 'the drawing') tamper(own);
        expect(painted, 'what is drawn is what is published').toEqual(frame);
        return true;
      });
      const outcome = await publish(mounted, own, operation, paint);
      expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
      expect(paint).toHaveBeenCalledTimes(1);
      unchanged(mounted, before);
      operation.release();
      mounted.unmount();
    }
  );

  it('carries nothing of its own into the replay: an `updates` offer, of any field, is not read', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const hijack = layer('hijack', 7);
    const offer = {
      ...ownPlan(mounted),
      updates: {
        layers: { hijack },
        deletedLayers: { hijack },
        activeLayerId: 'hijack',
        totalSize: { width: 1, height: 1 },
        documentFrame: { x: 0, y: 0, width: 1, height: 1 },
        documentResolution: 1,
        selections: [{ id: 'hijack' }],
        activeSelectionId: 'hijack',
        fileName: 'unrelated.png',
      },
    } as HistoryPlan;
    expect(await publish(mounted, offer, operation)).toEqual({ status: 'published', presentation: 'durable' });
    for (const state of [mounted.store(), mounted.rendered()]) {
      expect(Object.keys(state.layers)).toEqual([layerId]);
      expect(state.deletedLayers).toEqual({});
      expect(state.activeLayerId).toBe(layerId);
      expect(state.documentFrame).toEqual(frame);
      expect(state.totalSize).toEqual(size);
      expect(state.documentResolution).toBe(before.documentResolution);
      expect(state.selections).toEqual([]);
      expect(state.fileName).toBe(before.fileName);
    }
    operation.release();
    mounted.unmount();
  });

  it.each([
    ['a row the accepted history does not have', { kind: 'jump', historyId: 'elsewhere' }],
    ['a toggle of a row it does not have', { kind: 'toggle', historyId: 'elsewhere' }],
    ['a kind of request it does not know', { kind: 'rewind', historyId: 'baseline' }],
    ['no request at all', undefined],
  ] as const)(
    'when it asks for %s: refused before anything is converted, composed or drawn, with or without a fallback to the legacy layers',
    async (_name, request) => {
      const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
      const mounted = mountOpen();
      const operation = hold(mounted);
      const before = mounted.store();
      const paint = vi.fn(() => true);
      // A conversion that would fall back to the legacy layers: it must never be reached.
      const withFallback = unreadableRow();
      const plan = { ...planTo(mounted, 0), request } as unknown as HistoryPlan;
      expect(await publish(mounted, plan, operation, paint)).toEqual({ status: 'refused', reason: 'incoherent' });
      expect(withFallback, 'the fallback was never reached').not.toHaveBeenCalled();
      expect(compose).not.toHaveBeenCalled();
      expect(paint).not.toHaveBeenCalled();
      expect(mounted.store()).toBe(before);
      operation.release();
      mounted.unmount();
    }
  );

  it('reads the base and the request once, at the offer: not after it has waited for the end of a release phase', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const plan = ownPlan(mounted);
    unreadableRow();
    const finish = insideRelease();
    const pending = mounted.rendered().publishHistoryPlan(plan, operation, () => true);
    (plan.request as { historyId: string }).historyId = 'elsewhere';
    (plan.base as { branchRevision: number }).branchRevision = 99;
    (plan.base as { history: unknown }).history = [];
    finish();
    let outcome: HistoryPlanOutcome | undefined;
    await act(async () => {
      outcome = await pending;
    });
    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    expect(mounted.store().historyIndex).toBe(0);
    operation.release();
    mounted.unmount();
  });

  it('when the plan cannot be read at all: refused, and nothing is asked of the Store', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const plan = ownPlan(mounted);
    Object.defineProperty(plan, 'base', {
      get() {
        throw new Error('unreadable');
      },
    });
    expect(await publish(mounted, plan, operation)).toEqual({ status: 'refused', reason: 'incoherent' });
    expect(compose).not.toHaveBeenCalled();
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.unmount();
  });

  it('derives the rows of a toggle itself: the row flips, the branch moves on, the cursor stays', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const cropRow = before.history[1];
    const plan: HistoryPlan = {
      ...planTo(mounted, 0),
      request: { kind: 'toggle', historyId: cropRow.id },
    };
    const outcome = await publish(mounted, plan, operation);
    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    const after = mounted.store();
    expect(after.history[1].disabled).toBe(true);
    expect(after.history[1].id).toBe(cropRow.id);
    expect(after.branchRevision).toBe(before.branchRevision + 1);
    expect(after.historyIndex).toBe(before.historyIndex);
    expect(mounted.rendered().history.map(({ id, disabled }) => [id, Boolean(disabled)])).toEqual(
      after.history.map(({ id, disabled }) => [id, Boolean(disabled)])
    );
    operation.release();
    mounted.unmount();
  });

  it('publishes the eight fields a navigation writes from its own replay of the rows: the first row of a two-layer document', async () => {
    const mounted = mountOpen('plan-eight', [layerId, secondLayerId]);
    // The lower layer is the active one: the replay keeps it while the row has it, and takes the top layer when it does not.
    mounted.dispatch({ type: 'SET_ACTIVE_LAYER', payload: layerId });
    const before = mounted.store();
    expect(before.activeLayerId).toBe(layerId);
    const operation = hold(mounted);
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, 0), operation)).toEqual({
      status: 'published',
      presentation: 'legacy',
    });
    for (const state of [mounted.store(), mounted.rendered()]) {
      expect(Object.keys(state.layers).sort()).toEqual([layerId, secondLayerId]);
      expect(state.deletedLayers).toEqual(before.deletedLayers);
      expect(state.deletedLayers, 'a copy, never the accepted record').not.toBe(before.deletedLayers);
      expect(state.activeLayerId, 'kept while the row still has it').toBe(layerId);
      expect(state.totalSize).toEqual(size);
      expect(state.documentFrame).toEqual(frame);
      expect(state.documentResolution).toBe(before.documentResolution);
      expect(state.selections).toEqual([]);
      expect(state.activeSelectionId).toBeNull();
    }
    operation.release();
    mounted.unmount();
  });

  it('draws a frame of its own: a drawing that moves it does not move the one the state keeps', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const paint = vi.fn((_layers: LayersRecord, painted: DocumentFrame) => {
      (painted as { width: number }).width = 1;
      return true;
    });
    expect(await publish(mounted, ownPlan(mounted), operation, paint)).toEqual({
      status: 'published',
      presentation: 'durable',
    });
    expect(mounted.store().documentFrame).toEqual(frame);
    expect(mounted.rendered().documentFrame).toEqual(frame);
    operation.release();
    mounted.unmount();
  });

  it('leaves the cursor where it is for a toggle of a row that is not the one it stands on', async () => {
    const mounted = mountOpen();
    const first = hold(mounted);
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, 0), first)).toEqual({ status: 'published', presentation: 'legacy' });
    first.release();
    expect(mounted.store().historyIndex).toBe(0);

    const second = hold(mounted);
    const cropRow = mounted.store().history[1];
    unreadableRow();
    const plan = planTo(mounted, 0, { request: { kind: 'toggle', historyId: cropRow.id } });
    expect(await publish(mounted, plan, second)).toEqual({ status: 'published', presentation: 'legacy' });
    expect(mounted.store().history[1].disabled).toBe(true);
    expect(mounted.store().historyIndex, 'the cursor stayed on the row it was on').toBe(0);
    second.release();
    mounted.unmount();
  });

  it('keeps a colour changed while the plan was composed: it is reduced over the latest state', async () => {
    const made = composed();
    const mounted = mountOpen();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
      mounted.dispatch({ type: 'SET_COLOR', payload: '#336699' });
      return made.composite;
    });
    const operation = hold(mounted);
    const outcome = await publish(mounted, planTo(mounted, 0), operation);
    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    expect(mounted.store().color).toBe('#336699');
    expect(mounted.rendered().color).toBe('#336699');
    expect(mounted.store().renderSelector.source).toBe('durable');
    operation.release();
    mounted.unmount();
  });

  describe('the opening row, as the hook’s own navigation and toggle treat it', () => {
    /** The accepted history with its opening row disabled, the cursor on it: what a toggle of the opening row leaves. */
    const disableOpening = (mounted: Mounted) => {
      const before = mounted.store();
      mounted.dispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: { documentFrame: frame, totalSize: size },
          timeline: {
            entries: before.history.map((row, at) => (at === 0 ? { ...row, disabled: true } : row)),
            cursor: 0,
            branchRevision: before.branchRevision + 1,
          },
        },
      });
    };

    it('is never disabled by a command', async () => {
      const mounted = mountOpen();
      const operation = hold(mounted);
      const before = mounted.store();
      const plan = planTo(mounted, 0, { request: { kind: 'toggle', historyId: before.history[0].id } });
      expect(await publish(mounted, plan, operation)).toEqual({ status: 'refused', reason: 'incoherent' });
      expect(mounted.store()).toBe(before);
      operation.release();
      mounted.unmount();
    });

    it.each([
      ['a jump to it', (id: string): HistoryPlan['request'] => ({ kind: 'jump', historyId: id }), 0],
      [
        'a toggle of another row while the cursor stands on it',
        (id: string): HistoryPlan['request'] => ({ kind: 'toggle', historyId: id }),
        1,
      ],
    ] as const)('is not shown while it is disabled: %s is refused', async (_name, request, row) => {
      const mounted = mountOpen();
      disableOpening(mounted);
      const operation = hold(mounted);
      const before = mounted.store();
      expect(before.history[0].disabled).toBe(true);
      const plan = planTo(mounted, 0, { request: request(before.history[row].id) });
      expect(await publish(mounted, plan, operation)).toEqual({ status: 'refused', reason: 'incoherent' });
      expect(mounted.store()).toBe(before);
      operation.release();
      mounted.unmount();
    });

    it('is only a row that opens the document: a first row of another kind can be disabled', async () => {
      const mounted = mountOpen();
      const before = mounted.store();
      mounted.dispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: { documentFrame: cropped, totalSize: { width: cropped.width, height: cropped.height } },
          timeline: {
            entries: before.history.map((row, at) => (at === 0 ? { ...row, actionName: 'Fill' as never } : row)),
            cursor: 1,
            branchRevision: before.branchRevision + 1,
          },
        },
      });
      const operation = hold(mounted);
      const plan = planTo(mounted, 1, { request: { kind: 'toggle', historyId: mounted.store().history[0].id } });
      unreadableRow();
      expect(await publish(mounted, plan, operation)).toEqual({ status: 'published', presentation: 'legacy' });
      expect(mounted.store().history[0].disabled).toBe(true);
      operation.release();
      mounted.unmount();
    });

    it('is enabled again by a toggle of itself', async () => {
      const mounted = mountOpen();
      disableOpening(mounted);
      const operation = hold(mounted);
      const before = mounted.store();
      unreadableRow();
      const plan = planTo(mounted, 0, { request: { kind: 'toggle', historyId: before.history[0].id } });
      expect(await publish(mounted, plan, operation)).toEqual({ status: 'published', presentation: 'legacy' });
      expect(mounted.store().history[0].disabled).toBe(false);
      operation.release();
      mounted.unmount();
    });
  });

  it('is one offer per command: a refused attempt uses it up before any producer starts again, and so does a published one', async () => {
    const made = composed();
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const refusedFirst = await publish(mounted, planTo(mounted, 0), operation, () => false);
    expect(refusedFirst).toEqual({ status: 'refused', reason: 'paint' });
    const composed1 = compose.mock.calls.length;
    const second = await publish(mounted, planTo(mounted, 0), operation);
    expect(second, 'the intent that was refused is ended: not offered again under the same owner').toEqual({
      status: 'refused',
      reason: 'operation',
    });
    expect(compose, 'and nothing was composed for it').toHaveBeenCalledTimes(composed1);
    operation.release();

    const fresh = hold(mounted);
    expect((await publish(mounted, planTo(mounted, 0), fresh)).status, 'a fresh command has its own').toBe('published');
    expect(await publish(mounted, planTo(mounted, 0), fresh)).toEqual({ status: 'refused', reason: 'operation' });
    fresh.release();
    mounted.unmount();
  });

  it("refuses an operation that is not this Store's, or not ready, before any producer, and asking too early does not end the intent", async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const mounted = mountOpen();
    const other = mountOpen('other-doc');
    const foreign = hold(other);
    expect(await publish(mounted, planTo(mounted, 0), foreign)).toEqual({ status: 'refused', reason: 'operation' });
    foreign.release();
    other.unmount();

    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    const operation = hold(mounted);
    expect(operation.pending(), 'it waits for the earlier holder').toBe(true);
    expect(await publish(mounted, planTo(mounted, 0), operation)).toEqual({ status: 'refused', reason: 'operation' });
    expect(compose, 'no producer for either').not.toHaveBeenCalled();

    earlier();
    await act(async () => {
      await Promise.resolve();
    });
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    expect(
      (await publish(mounted, planTo(mounted, 0), operation)).status,
      'the offer made before it was ready did not use its one up'
    ).toBe('published');
    operation.release();
    mounted.unmount();
  });
});

describe('the replay is made by the Store, in the step that judged the plan', () => {
  it('is made once, over the accepted state that was judged, with the derived timeline and the display ratio of the page', async () => {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    vi.stubGlobal('devicePixelRatio', 2);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const accepted = mounted.store();
    expect(await publish(mounted, planTo(mounted, 0), operation)).toEqual({
      status: 'published',
      presentation: 'durable',
    });
    expect(replayProbe.calls).toHaveLength(1);
    const [call] = replayProbe.calls;
    expect(call.accepted, 'the accepted state as the judge read it, not a copy the caller made').toBe(accepted);
    expect(call.entries, 'the rows of a jump are the accepted rows').toBe(accepted.history);
    expect(call.targetIndex).toBe(0);
    expect(call.switched, 'a jump is not compared with the accepted timeline').toBe(false);
    expect(call.dpr).toBe(2);
    operation.release();
    mounted.unmount();
  });

  it('compares a toggle with the accepted rows: the replay is a switch, over the derived rows, at the cursor the toggle leaves', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const accepted = mounted.store();
    unreadableRow();
    const plan = planTo(mounted, 1, { request: { kind: 'toggle', historyId: accepted.history[1].id } });
    expect(await publish(mounted, plan, operation)).toEqual({ status: 'published', presentation: 'legacy' });
    const [call] = replayProbe.calls;
    expect(call.switched).toBe(true);
    expect(call.targetIndex, 'the cursor stays where it was').toBe(accepted.historyIndex);
    const rows = call.entries as HistoryItem[];
    expect(rows.map(({ id, disabled }) => [id, Boolean(disabled)])).toEqual([
      [accepted.history[0].id, false],
      [accepted.history[1].id, true],
    ]);
    operation.release();
    mounted.unmount();
  });

  it('is not made for a plan that is refused before it: an ended operation, a stale base, a row that is not there, a plan that cannot be read', async () => {
    const mounted = mountOpen();
    const ended = hold(mounted);
    ended.release();
    expect(await publish(mounted, planTo(mounted, 0), ended)).toEqual({ status: 'refused', reason: 'operation' });

    // Each offer is a command of its own: a refusal ends the intent, and the same operation is not offered a second plan.
    const staleOperation = hold(mounted);
    const stale = planTo(mounted, 0);
    ownEdit(mounted, staleOperation);
    expect(await publish(mounted, stale, staleOperation)).toEqual({ status: 'refused', reason: 'stale' });
    staleOperation.release();
    const elsewhere = hold(mounted);
    expect(
      await publish(mounted, planTo(mounted, 0, { request: { kind: 'jump', historyId: 'elsewhere' } }), elsewhere)
    ).toEqual({ status: 'refused', reason: 'incoherent' });
    elsewhere.release();
    const unreadableOperation = hold(mounted);
    const unreadable = planTo(mounted, 0);
    Object.defineProperty(unreadable, 'request', {
      get() {
        throw new Error('unreadable');
      },
    });
    expect(await publish(mounted, unreadable, unreadableOperation)).toEqual({
      status: 'refused',
      reason: 'incoherent',
    });
    expect(replayProbe.calls, 'nothing was replayed for any of them').toHaveLength(0);
    unreadableOperation.release();
    mounted.unmount();
  });

  it('waits for the end of a release phase first: the replay is made after it, over the state then accepted', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    unreadableRow();
    const finish = insideRelease();
    const pending = mounted.rendered().publishHistoryPlan(planTo(mounted, 0), operation, () => true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(replayProbe.calls, 'no native work while a release callback runs').toHaveLength(0);
    finish();
    await act(async () => {
      await pending;
    });
    expect(replayProbe.calls).toHaveLength(1);
    operation.release();
    mounted.unmount();
  });

  it.each([
    ['a layer that would lose its place in the stack', new MissingInsertionAnchorError('layer-9'), 'anchor-missing'],
    [
      'the same, named by the entry replay was at',
      new HistoryReplayEntryError('crop', SET_DOCUMENT_FRAME_ACTION, new MissingInsertionAnchorError('layer-9')),
      'anchor-missing',
    ],
    [
      'a switch that would leave a later edit outside the pixels it gets',
      new RasterFrameMismatchError(false),
      'raster-changed',
    ],
    ['a switch that could not be checked', new RasterFrameMismatchError(true), 'raster-unchecked'],
    ['any other failure of replay', new Error('a processor threw'), 'failed'],
    ['a thing that is not an error', 'refused', 'failed'],
    ['a cause chain that leads back to itself', selfReferential(), 'failed'],
  ] as const)(
    'when replay fails with %s: refused as a replay and why, nothing converted, composed or drawn, nothing published, and the intent is ended',
    async (_name, failure, why) => {
      const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
      const convert = vi.spyOn(historyAdapter, 'convertLegacyHistorySafely');
      const mounted = mountOpen();
      const operation = hold(mounted);
      const before = mounted.store();
      const paint = vi.fn(() => true);
      // Opening the document converted its rows; what is asked is whether the plan converts anything.
      convert.mockClear();
      replayProbe.fail = failure;
      expect(await publish(mounted, planTo(mounted, 0), operation, paint)).toEqual({
        status: 'refused',
        reason: 'replay',
        failure: why,
      });
      expect(compose).not.toHaveBeenCalled();
      expect(convert).not.toHaveBeenCalled();
      expect(paint).not.toHaveBeenCalled();
      expect(mounted.store(), 'the accepted document is as it was').toBe(before);
      // The intent a refusal ended is not offered again under the same owner, even once the cause is gone; a fresh command is.
      replayProbe.fail = undefined;
      await expectEnded(mounted, operation);
      unreadableRow();
      const fresh = hold(mounted);
      expect(await publish(mounted, planTo(mounted, 0), fresh)).toEqual({
        status: 'published',
        presentation: 'legacy',
      });
      fresh.release();
      mounted.unmount();
    }
  );

  it('reports the entries replay skipped once the replay is accepted, and not when it is refused', async () => {
    const diagnostics = [{ code: 'affine-refused', historyId: 'crop', error: new Error('degenerate') }];
    const mounted = mountOpen();
    const refusing = hold(mounted);
    replayProbe.diagnostics = diagnostics;
    expect(await publish(mounted, planTo(mounted, 0), refusing, () => false)).toEqual({
      status: 'refused',
      reason: 'paint',
    });
    expect(console.error).not.toHaveBeenCalledWith(
      'History replay skipped an entry (affine-refused)',
      expect.anything()
    );
    refusing.release();

    const operation = hold(mounted);
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, 0), operation)).toEqual({
      status: 'published',
      presentation: 'legacy',
    });
    expect(console.error).toHaveBeenCalledWith(
      'History replay skipped an entry (affine-refused)',
      diagnostics[0].error
    );
    operation.release();
    mounted.unmount();
  });
});

describe('the commit is the command’s alone', () => {
  it('is not written by a caller that only has the action: a permit without the command’s context publishes nothing', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const forged: HistoryPlanCommit = {
      type: 'COMMIT_HISTORY_PLAN',
      payload: {
        replay: {
          updates: { documentFrame: frame, totalSize: size },
          timeline: { entries: before.history, cursor: 0, branchRevision: before.branchRevision },
          durableDocument: before.durableDocument,
          durableStatus: before.durableStatus,
          durableDiagnostics: before.durableDiagnostics,
        },
        presentation: null,
      },
    };
    expect(submitOwnWrite(operation, forged)).toBe(true);
    mounted.dispatch(forged as unknown as PublicAction);
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.dispatch(forged as unknown as PublicAction);
    expect(mounted.store(), 'nor when nothing holds the page').toBe(before);
    mounted.unmount();
  });
});

describe('the canvases a replay made are given back when the command publishes nothing, and only those that nothing holds', () => {
  const third = 'layer-3';
  const fourth = 'layer-4';
  /** The canvas the replay of the first command made for a layer, as the builder returned it. */
  const madeFor = (id: string) =>
    replayProbe.builds[0].updates.layers[id].tmpCanvas as { width: number; height: number };
  /** A document whose first layer is in the opening row and whose others were made after it, so that a replay makes a canvas for each. */
  const mountMade = (ids: readonly string[], deleted: LayersRecord = {}) =>
    mountOpen('plan-doc', ids, ids.slice(1), deleted);
  /** The last row before the crop: every layer made, and the cursor not where the accepted state is. */
  const lastMadeRow = (mounted: Mounted) => mounted.store().history.findIndex(({ id }) => id === 'plan-doc-crop') - 1;

  it('gives back all of them when the command is refused after the replay, and the accepted state keeps what it holds', async () => {
    const mounted = mountMade([layerId, secondLayerId, third]);
    const operation = hold(mounted);
    const before = mounted.store();
    let owed: ReturnType<typeof oweMemory> | undefined;
    replayProbe.after = () => {
      expect(madeFor(secondLayerId).width, 'the replay made a canvas').toBeGreaterThan(0);
      expect(madeFor(third).width, 'and another').toBeGreaterThan(0);
      owed = oweMemory();
    };
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, lastMadeRow(mounted)), operation)).toEqual({
      status: 'refused',
      reason: 'memory',
    });
    expect(madeFor(secondLayerId).width).toBe(0);
    expect(madeFor(third).width).toBe(0);
    expect(mounted.store(), 'nothing was published').toBe(before);
    owed!.settle();
    operation.release();
    mounted.unmount();
  });

  it('gives back all of them when the drawing is refused', async () => {
    const mounted = mountMade([layerId, secondLayerId, third]);
    const operation = hold(mounted);
    const before = mounted.store();
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, lastMadeRow(mounted)), operation, () => false)).toEqual({
      status: 'refused',
      reason: 'paint',
    });
    expect(madeFor(secondLayerId).width).toBe(0);
    expect(madeFor(third).width).toBe(0);
    expect(mounted.store(), 'none of them published').toBe(before);
    operation.release();
    mounted.unmount();
  });

  it('gives back what it made when the command ends by a throw', async () => {
    const mounted = mountMade([layerId, secondLayerId, third]);
    const operation = hold(mounted);
    const asked = vi.spyOn(pageView(), 'hasUnsettledMemory');
    asked.mockReturnValueOnce(false).mockImplementation(() => {
      throw new Error('the page cannot say what it owes');
    });
    try {
      await act(async () => {
        await expect(
          mounted.rendered().publishHistoryPlan(planTo(mounted, lastMadeRow(mounted)), operation, () => true)
        ).rejects.toThrow('the page cannot say what it owes');
      });
    } finally {
      asked.mockRestore();
    }
    expect(madeFor(secondLayerId).width).toBe(0);
    expect(madeFor(third).width).toBe(0);
    operation.release();
    mounted.unmount();
  });

  it('asks on the exits of a composition that publish nothing: the compositor gives up, and the presentation falls back and the drawing is refused', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const mounted = mountOpen('plan-doc', [layerId, secondLayerId]);
    const before = mounted.store();
    const ended = async (label: string, paint: () => boolean = () => true) => {
      const giveBack = vi.fn();
      replayProbe.giveBack = giveBack;
      const operation = hold(mounted);
      const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);
      expect(outcome.status, label).toBe('refused');
      expect(giveBack, label).toHaveBeenCalledTimes(1);
      expect(giveBack.mock.calls[0][0], `${label}: what the accepted state holds`).toEqual(
        Object.values(before.layers)
      );
      operation.release();
    };

    compose.mockRejectedValueOnce(new DOMException('the command ended', 'AbortError'));
    await ended('the compositor gives up');
    compose.mockImplementationOnce(async () => {
      throw new DurableCompositionRefusal('renderer-incompatible', 'not the renderer\u2019s');
    });
    await ended('the presentation falls back and the drawing is refused', () => false);
    expect(compose).toHaveBeenCalledTimes(2);
    expect(mounted.store(), 'none of them published').toBe(before);
    mounted.unmount();
  });

  it('asks what is held once, when the command is over: the layers, the deleted layers and what a staged preview draws from', async () => {
    const giveBack = vi.fn();
    replayProbe.giveBack = giveBack;
    const deleted = layer('deleted-layer');
    const mounted = mountMade([layerId, secondLayerId], { 'deleted-layer': deleted });
    const operation = hold(mounted);
    const staged = layer('preview-only');
    const base = layer('preview-base');
    mounted.rendered().previewLayers.current = {
      [layerId]: { layer: staged, baseLayer: base },
      [secondLayerId]: { layer: base },
    };
    let owed: ReturnType<typeof oweMemory> | undefined;
    replayProbe.after = () => {
      owed = oweMemory();
    };
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, lastMadeRow(mounted)), operation)).toEqual({
      status: 'refused',
      reason: 'memory',
    });

    expect(giveBack, 'once, whichever way the command ended').toHaveBeenCalledTimes(1);
    const [holders] = giveBack.mock.calls[0] as [Layer[]];
    const state = mounted.store();
    expect(Object.keys(state.deletedLayers), 'the accepted state keeps it').toEqual(['deleted-layer']);
    expect(holders, 'the layers the Store holds, and the layers of the previews').toEqual([
      ...Object.values(state.layers),
      deleted,
      staged,
      base,
      base,
    ]);
    mounted.rendered().previewLayers.current = {};
    owed!.settle();
    operation.release();
    mounted.unmount();
  });

  it('asks what is held of the state the Store has when the command is over, not of the one the replay started from', async () => {
    const giveBack = vi.fn();
    replayProbe.giveBack = giveBack;
    const mounted = mountMade([layerId, secondLayerId]);
    const operation = hold(mounted);
    const started = mounted.store().layers;
    let owed: ReturnType<typeof oweMemory> | undefined;
    // The command's own write while it composes: a layer of the accepted state is replaced by another object.
    replayProbe.after = () => {
      const replacement = { ...started[layerId], name: 'written while the replay was made' };
      const write = { type: 'SET_LAYERS', payload: { ...started, [layerId]: replacement } } as const;
      expect(submitOwnWrite(operation, write), 'the command may write on its own page').toBe(true);
      mounted.dispatch(write);
      owed = oweMemory();
    };
    unreadableRow();
    expect((await publish(mounted, planTo(mounted, lastMadeRow(mounted)), operation)).status).toBe('refused');

    expect(giveBack).toHaveBeenCalledTimes(1);
    const [holders] = giveBack.mock.calls[0] as [Layer[]];
    expect(mounted.store().layers[layerId], 'the write is the state now').not.toBe(started[layerId]);
    expect(holders, 'what holds now').toEqual(Object.values(mounted.store().layers));
    expect(holders).toContain(mounted.store().layers[layerId]);
    expect(holders).not.toContain(started[layerId]);
    owed!.settle();
    operation.release();
    mounted.unmount();
  });

  it('keeps a canvas a staged preview still draws from, as the hook\u2019s navigation does, and gives back the rest', async () => {
    const mounted = mountMade([layerId, secondLayerId, third, fourth]);
    const operation = hold(mounted);
    let owed: ReturnType<typeof oweMemory> | undefined;
    replayProbe.after = (built) => {
      const { layers } = built.updates;
      mounted.rendered().previewLayers.current = {
        [layerId]: { layer: mounted.store().layers[layerId], baseLayer: layers[secondLayerId] },
        [third]: { layer: layers[third] },
      };
      owed = oweMemory();
    };
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, lastMadeRow(mounted)), operation)).toEqual({
      status: 'refused',
      reason: 'memory',
    });
    expect(madeFor(secondLayerId).width, 'the base a preview was made from').toBeGreaterThan(0);
    expect(madeFor(third).width, 'the layer a preview shows').toBeGreaterThan(0);
    expect(madeFor(fourth).width, 'nobody holds it').toBe(0);
    mounted.rendered().previewLayers.current = {};
    owed!.settle();
    operation.release();
    mounted.unmount();
  });

  it('gives nothing back for a publication: the layers it installed are the replay\u2019s own and hold what it made', async () => {
    const giveBack = vi.fn();
    replayProbe.giveBack = giveBack;
    const mounted = mountMade([layerId, secondLayerId, third]);
    const operation = hold(mounted);
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, lastMadeRow(mounted)), operation)).toEqual({
      status: 'published',
      presentation: 'legacy',
    });
    expect(giveBack).not.toHaveBeenCalled();
    for (const id of [secondLayerId, third]) {
      const published = mounted.store().layers[id];
      expect(published.tmpCanvas, id).toBe(madeFor(id));
      expect(published.bitmap, `${id}: a raster is held in both fields`).toBe(madeFor(id));
      expect(madeFor(id).width, `${id} is intact`).toBeGreaterThan(0);
    }
    operation.release();
    mounted.unmount();
  });

  it('gives nothing back for a durable publication either', async () => {
    const giveBack = vi.fn();
    replayProbe.giveBack = giveBack;
    const composition = composed([layerId, secondLayerId]);
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composition.composite);
    const mounted = mountOpen('plan-doc', [layerId, secondLayerId]);
    const operation = hold(mounted);
    expect(await publish(mounted, planTo(mounted, 0), operation)).toEqual({
      status: 'published',
      presentation: 'durable',
    });
    expect(giveBack).not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
  });

  it('is not a reason to end the command by a throw, or to change its refusal, when a canvas cannot be given back and the logger throws', async () => {
    replayProbe.giveBack = () => {
      throw new Error('a canvas that will not give its backing back');
    };
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('the logger is gone');
    });
    const mounted = mountMade([layerId, secondLayerId]);
    const operation = hold(mounted);
    let owed: ReturnType<typeof oweMemory> | undefined;
    replayProbe.after = () => {
      owed = oweMemory();
    };
    unreadableRow();
    expect(await publish(mounted, planTo(mounted, lastMadeRow(mounted)), operation)).toEqual({
      status: 'refused',
      reason: 'memory',
    });
    owed!.settle();
    operation.release();
    mounted.unmount();
  });
});

describe('a diagnostic that cannot be made changes nothing the command decided', () => {
  const logger = () =>
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('the logger is gone');
    });
  /** A settlement that the conversion of the plan defers, standing in for the asset registrations of a document that has some. */
  function deferred() {
    const real = historyAdapter.convertLegacyHistorySafely;
    const settlement = { commit: vi.fn(), rollback: vi.fn() };
    vi.spyOn(historyAdapter, 'convertLegacyHistorySafely').mockImplementation((history, options) => {
      const result = real(history, options);
      return options?.deferAssetSettlement ? { ...result, settlement: settlement as never } : result;
    });
    return settlement;
  }
  /** The first release the page runs is the accepting dispatch's own sweep: a throw there comes after the Store has accepted. */
  function faultAfterAcceptance() {
    const view = pageView();
    const real = view.runRelease.bind(view);
    let first = true;
    const faults: unknown[] = [];
    vi.spyOn(view, 'runRelease').mockImplementation(((release: () => unknown) => {
      if (first) {
        first = false;
        const fault = new Error('a step after acceptance');
        faults.push(fault);
        throw fault;
      }
      return real(release);
    }) as never);
    return faults;
  }
  async function arranged() {
    const made = composed();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const settlement = deferred();
    return { made, mounted, operation, settlement, before: mounted.store() };
  }

  it.each([
    ['an ordinary logger', () => undefined],
    ['a logger that throws', logger],
  ])('keeps what the Store accepted when a step after acceptance throws, with %s', async (_name, arm) => {
    const { made, mounted, operation, settlement, before } = await arranged();
    const faults = faultAfterAcceptance();
    arm();
    const paint = vi.fn(() => true);

    const outcome = await publish(mounted, planTo(mounted, 0), operation, paint);

    expect(faults, 'the step after acceptance did throw').toHaveLength(1);
    expect(outcome, 'published, not refused and not thrown').toEqual({ status: 'published', presentation: 'durable' });
    expect(mounted.store(), 'the accepted state is the one that was installed').not.toBe(before);
    expect(mounted.store().historyIndex).toBe(0);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(made.releaseDetached, 'what the accepted state holds is not given back').not.toHaveBeenCalled();
    expect(made.releaseComposite, 'the composition is').toHaveBeenCalledTimes(1);
    expect(settlement.commit, 'the conversion is committed').toHaveBeenCalledTimes(1);
    expect(settlement.commit.mock.calls[0][0]).toBe(mounted.store().durableDocument);
    expect(settlement.rollback).not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
  });

  it('is refused for the reason it was refused, not for the logger, when the drawing throws', async () => {
    const { made, mounted, operation, settlement, before } = await arranged();
    logger();

    const outcome = await publish(mounted, planTo(mounted, 0), operation, () => {
      throw new Error('canvas lost');
    });

    expect(outcome).toEqual({ status: 'refused', reason: 'paint' });
    expect(mounted.store()).toBe(before);
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    expect(made.releaseComposite).toHaveBeenCalledTimes(1);
    expect(settlement.rollback).toHaveBeenCalledTimes(1);
    expect(settlement.commit).not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
  });

  it('still retires the composition and rolls the conversion back when giving back the layers throws and so does the logger', async () => {
    const { made, mounted, operation, settlement, before } = await arranged();
    made.releaseDetached.mockImplementation(() => {
      throw new Error('the layers would not go');
    });
    logger();

    const outcome = await publish(mounted, planTo(mounted, 0), operation, () => false);

    expect(outcome).toEqual({ status: 'refused', reason: 'paint' });
    expect(mounted.store()).toBe(before);
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    expect(made.releaseComposite, 'the composition is retired whatever the layers did').toHaveBeenCalledTimes(1);
    expect(settlement.rollback, 'and the conversion is rolled back once').toHaveBeenCalledTimes(1);
    expect(settlement.commit).not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
  });

  it.each([
    ['published', true, 'commit'],
    ['refused', false, 'rollback'],
  ] as const)(
    'still settles the conversion (%s: %s) when retiring the composition throws and so does the logger',
    async (_name, draws, settled) => {
      const { made, mounted, operation, settlement } = await arranged();
      made.releaseComposite.mockImplementation(() => {
        throw new Error('the composition would not go');
      });
      logger();

      const outcome = await publish(mounted, planTo(mounted, 0), operation, () => draws);

      expect(outcome.status).toBe(draws ? 'published' : 'refused');
      expect(made.releaseComposite).toHaveBeenCalledTimes(1);
      const other = settled === 'commit' ? 'rollback' : 'commit';
      expect(settlement[settled], 'the conversion is settled once, the way the command ended').toHaveBeenCalledTimes(1);
      expect(settlement[other]).not.toHaveBeenCalled();
      operation.release();
      mounted.unmount();
    }
  );

  it('falls back to the legacy layers when the composed ones are not the renderer\u2019s and giving them back throws with a logger that throws', async () => {
    const made = composed();
    (made.composite.layers as Record<string, MaterializedLayer>)[layerId] = {
      ...made.composite.layers[layerId],
      bounds: { ...pos, width: pos.width + 50 },
    };
    made.releaseDetached.mockImplementation(() => {
      throw new Error('the layers would not go');
    });
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(made.composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    logger();

    const outcome = await publish(mounted, planTo(mounted, 0), operation);

    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    expect(made.releaseDetached, 'it was attempted, once').toHaveBeenCalledTimes(1);
    expect(made.releaseComposite).toHaveBeenCalledTimes(1);
    operation.release();
    mounted.unmount();
  });

  it('refuses a replay that cannot be made as a replay, with a logger that throws', async () => {
    const { mounted, operation, settlement, before } = await arranged();
    replayProbe.fail = new Error('the replay cannot be made');
    logger();

    const outcome = await publish(mounted, planTo(mounted, 0), operation);

    expect(outcome.status).toBe('refused');
    expect((outcome as { reason: string }).reason).toBe('replay');
    expect(mounted.store()).toBe(before);
    expect(settlement.commit).not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
  });

  it('refuses a conversion that cannot be read, rolling it back, with a logger that throws', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    const before = mounted.store();
    const real = historyAdapter.convertLegacyHistorySafely;
    const settlement = { commit: vi.fn(), rollback: vi.fn() };
    vi.spyOn(historyAdapter, 'convertLegacyHistorySafely').mockImplementation((history, options) => {
      const result = real(history, options);
      return options?.deferAssetSettlement
        ? { ...result, diagnostics: 42 as never, settlement: settlement as never }
        : result;
    });
    logger();

    const outcome = await publish(mounted, planTo(mounted, 0), operation);

    expect(outcome).toEqual({ status: 'refused', reason: 'conversion' });
    expect(settlement.rollback).toHaveBeenCalledTimes(1);
    expect(mounted.store()).toBe(before);
    operation.release();
    mounted.unmount();
  });

  it('is refused as stale, and gives everything back, when the dispatch throws before the Store accepted and the logger throws', async () => {
    const { made, mounted, operation, settlement, before } = await arranged();
    const claim = vi.spyOn(DocumentPresentationScope.prototype, 'trackPublishedLease').mockImplementation(() => {
      throw new Error('the scope would not take the lease');
    });
    logger();

    const outcome = await publish(mounted, planTo(mounted, 0), operation);

    expect(claim).toHaveBeenCalled();
    expect(outcome).toEqual({ status: 'refused', reason: 'stale' });
    expect(mounted.store(), 'nothing was installed').toBe(before);
    expect(made.releaseDetached).toHaveBeenCalledTimes(1);
    expect(made.releaseComposite).toHaveBeenCalledTimes(1);
    expect(settlement.rollback).toHaveBeenCalledTimes(1);
    expect(settlement.commit).not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
  });

  it('publishes when the sweep of departed bitmaps fails after acceptance and cannot say so', async () => {
    const { made, mounted, operation, settlement, before } = await arranged();
    const sweep = vi.spyOn(DocumentPresentationScope.prototype, 'retireUnreferenced').mockImplementation(() => {
      throw new Error('the sweep failed');
    });
    logger();

    const outcome = await publish(mounted, planTo(mounted, 0), operation);

    expect(sweep).toHaveBeenCalled();
    expect(outcome).toEqual({ status: 'published', presentation: 'durable' });
    expect(mounted.store()).not.toBe(before);
    expect(made.releaseDetached).not.toHaveBeenCalled();
    expect(settlement.commit).toHaveBeenCalledTimes(1);
    expect(settlement.rollback).not.toHaveBeenCalled();
    operation.release();
    mounted.unmount();
  });

  it('publishes when the entries the replay skipped cannot be reported', async () => {
    const mounted = mountOpen();
    const operation = hold(mounted);
    replayProbe.diagnostics = [{ code: 'affine-refused', historyId: 'crop', error: new Error('degenerate') }];
    unreadableRow();
    logger();

    const outcome = await publish(mounted, planTo(mounted, 0), operation);

    expect(outcome).toEqual({ status: 'published', presentation: 'legacy' });
    operation.release();
    mounted.unmount();
  });
});

describe('the host paint of a command, settled with the answer of the real Store', () => {
  /** The visible canvas at the size the cropped document has now; the plan below is for the whole first row. */
  function visibleCanvas() {
    const canvas = document.createElement('canvas');
    canvas.width = cropped.width;
    canvas.height = cropped.height;
    return canvas;
  }
  const hostOf = (mounted: Mounted, operation: EditorOperation, canvas: HTMLCanvasElement) =>
    createHistoryPaint({
      canvas: () => canvas,
      devicePixelRatio: () => 1,
      holdsTarget: () => mounted.rendered().ownsReadyOperation(operation),
    });

  it('accepts the paint of a published command: the canvas shows the target and the copy is given back', async () => {
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const canvas = visibleCanvas();
    const host = hostOf(mounted, operation, canvas);

    const outcome = await publish(mounted, planTo(mounted, 0), operation, host.paint);

    expect(outcome.status).toBe('published');
    expect([canvas.width, canvas.height], 'the canvas shows the first row').toEqual([frame.width, frame.height]);
    expect(host.settle(outcome.status === 'published')).toEqual({ state: 'accepted', copyGivenBack: true });
    operation.release();
    mounted.unmount();
  });

  it('puts the canvas back, as the same owner and before it releases the page, when the Store refused after the paint', async () => {
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const canvas = visibleCanvas();
    const host = hostOf(mounted, operation, canvas);
    const before = mounted.store();
    let debt: ReturnType<typeof oweMemory> | undefined;

    // The drawing has drawn, and leaves memory owing: the Store refuses the publication after it.
    const outcome = await publish(mounted, planTo(mounted, 0), operation, (layers, shown) => {
      const drawn = host.paint(layers, shown);
      expect([canvas.width, canvas.height], 'it did paint the target').toEqual([frame.width, frame.height]);
      debt = oweMemory();
      return drawn;
    });

    expect(outcome).toEqual({ status: 'refused', reason: 'memory' });
    expect(mounted.store(), 'nothing was installed').toBe(before);
    expect(operation.isHeld(), 'the page is still held: the host restores before it lets go').toBe(true);

    expect(host.settle(false)).toEqual({ state: 'restored' });

    expect([canvas.width, canvas.height], 'the canvas shows the accepted state again').toEqual([
      cropped.width,
      cropped.height,
    ]);
    expect(host.held()).toBe(false);
    operation.release();
    debt?.settle();
    mounted.unmount();
  });

  it('leaves a canvas the command no longer holds alone when the command ended inside the drawing', async () => {
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed().composite);
    const mounted = mountOpen();
    const operation = hold(mounted);
    const canvas = visibleCanvas();
    const host = hostOf(mounted, operation, canvas);

    const outcome = await publish(mounted, planTo(mounted, 0), operation, (layers, shown) => {
      const drawn = host.paint(layers, shown);
      operation.release();
      return drawn;
    });

    expect(outcome).toEqual({ status: 'refused', reason: 'operation' });
    expect(host.settle(false), 'no owner is left to put pixels back for').toEqual({
      state: 'left',
      restore: 'not-current',
    });
    expect([canvas.width, canvas.height], 'and the canvas was not written over').toEqual([frame.width, frame.height]);
    expect(host.held()).toBe(false);
    mounted.unmount();
  });
});
