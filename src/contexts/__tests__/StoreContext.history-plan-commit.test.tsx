/**
 * The private commit of a History plan (PEWORK-1672): the published timeline and the presentation of its target are ONE transition
 * of the real Store, not two dispatches with a pending selector between them. Nothing dispatches it yet; these tests are its
 * qualification: it equals what the two writes of today produce, it is accepted whole or refused whole, it reduces over the latest
 * state, and while a command holds the page it is admitted only as the exact write that command permitted for itself, once.
 */
import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import * as durableCompositor from '../durable-compositor.ts';
import type { DurableComposite } from '../durable-compositor.ts';
import { submitOwnWrite, type EditorAuthority } from '../editor-authority.ts';
import { deriveSetDocumentFrameEntry } from '../history-adapter.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { MaterializedLayer } from '../materialization.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import {
  StoreProvider,
  useStore,
  type HistoryPlanCommit,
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

const layerId = 'layer-1';
const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };
const cropped = { x: 20, y: 10, width: 200, height: 150 };
const pos = { x: 0, y: 0, width: 100, height: 80 };

function layer(): Layer {
  return {
    ...createMockLayer({ id: layerId, pos }),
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
function mountOpen(documentId = 'plan-doc'): Mounted {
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
  const layers: LayersRecord = { [layerId]: layer() };
  act(() => {
    ref.current![1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [baseline(layers)],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame },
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

/** The composite of one layer whose bitmap the compositor hands over. */
function compositeOf(): DurableComposite {
  const bitmap = createMockImageBitmap(pos.width, pos.height);
  const materialized: MaterializedLayer = {
    layerId,
    bitmap,
    bounds: pos,
    visible: true,
    opacity: 1,
    blendMode: 'source-over',
    lease: {
      key: `lease-${Math.random()}`,
      bitmap,
      byteSize: pos.width * pos.height * 4,
      metadata: pos,
      release: vi.fn(),
    },
  };
  const layers = { [layerId]: materialized };
  return {
    bitmap,
    frame,
    layers,
    takeLayers: () => ({ layers, release: vi.fn() }),
    release: vi.fn(),
  };
}

/**
 * What the two writes of today produce for a replay to the first row, taken from a scratch Store: the committed replay payload, the
 * presentation it resolves to, and the state after both. The plan of the Store under test is built from these, so it is what the
 * dispatcher and the publisher would have made.
 */
async function twoWrites() {
  vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(compositeOf());
  const scratch = mountOpen();
  const layers: LayersRecord = { [layerId]: scratch.store().layers[layerId] };
  const entries = scratch.store().history;
  act(() => {
    scratch.dispatch({
      type: 'APPLY_HISTORY_REPLAY',
      payload: {
        updates: { layers, documentFrame: frame, totalSize: size },
        timeline: { entries, cursor: 0, branchRevision: scratch.store().branchRevision },
      },
    });
  });
  const replayed = scratch.store();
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
  const replay: HistoryPlanCommit['payload']['replay'] = {
    updates: { layers, documentFrame: frame, totalSize: size },
    timeline: { entries, cursor: 0, branchRevision: replayed.branchRevision },
    durableDocument: replayed.durableDocument,
    durableStatus: replayed.durableStatus,
    durableDiagnostics: replayed.durableDiagnostics,
  };
  const presentation = {
    record: presented.durablePresentation,
    projection: presented.durableRenderProjection,
    runtimeLayers: presented.layers,
  };
  return { replay, presentation, presented, replayed };
}

const observed = (state: StoreData) => ({
  history: state.history,
  historyIndex: state.historyIndex,
  branchRevision: state.branchRevision,
  documentRevision: state.documentRevision,
  durableDocument: state.durableDocument,
  durableStatus: state.durableStatus,
  durableDiagnostics: state.durableDiagnostics,
  durablePresentation: state.durablePresentation,
  durableRenderProjection: state.durableRenderProjection,
  renderSelector: state.renderSelector,
  layers: state.layers,
  hasUnsavedChanges: state.hasUnsavedChanges,
  documentFrame: state.documentFrame,
  totalSize: state.totalSize,
});

const commit = (payload: HistoryPlanCommit['payload']): HistoryPlanCommit => ({ type: 'COMMIT_HISTORY_PLAN', payload });
/** The store dispatch is typed for the public actions; the private one is dispatched the way the Store's own code will. */
const send = (mounted: Mounted, action: HistoryPlanCommit) => mounted.dispatch(action as unknown as PublicAction);

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  for (let i = 0; i < 3 && pageView().hasUnsettledMemory(); i++) pageView().retryUnsettledMemory();
  vi.restoreAllMocks();
  resetOpenPhysicalScopeForTests();
  created.authorities.length = 0;
});

describe('COMMIT_HISTORY_PLAN as one transition', () => {
  it('equals what the replay write and the presentation write produce one after the other, durable presentation included', async () => {
    const { replay, presentation, presented } = await twoWrites();
    expect(presented.durablePresentation.status, 'the reference run did publish a durable presentation').toBe(
      'durable'
    );
    const mounted = mountOpen();
    send(mounted, commit({ replay, presentation }));
    expect(observed(mounted.store())).toEqual(observed(presented));
    expect(mounted.store().renderSelector.source).toBe('durable');
    mounted.unmount();
  });

  it('is never rendered with the selector pending: the first state React sees after it is already resolved', async () => {
    const { replay, presentation } = await twoWrites();
    const mounted = mountOpen();
    const rendered = mounted.renders.length;
    send(mounted, commit({ replay, presentation }));
    const after = mounted.renders.slice(rendered);
    expect(after.length).toBeGreaterThan(0);
    expect(after).not.toContain('pending');
    expect(after.at(-1)).toBe('durable');
    mounted.unmount();
  });

  it('refuses the whole of it when the presentation is not the one of the timeline: the state comes back as it was', async () => {
    const { replay, presentation } = await twoWrites();
    const mounted = mountOpen();
    const before = mounted.store();
    const projection = presentation.projection && { ...presentation.projection, historyCursor: 99 };
    send(mounted, commit({ replay, presentation: { ...presentation, projection } }));
    expect(mounted.store(), 'the timeline half was not kept').toBe(before);
    mounted.unmount();
  });

  it('refuses the whole of it when a presentation is given for a sidecar that is not current', async () => {
    const { replay, presentation } = await twoWrites();
    const mounted = mountOpen();
    const before = mounted.store();
    send(
      mounted,
      commit({
        replay: { ...replay, durableDocument: null, durableStatus: 'unavailable' },
        presentation,
      })
    );
    expect(mounted.store()).toBe(before);
    mounted.unmount();
  });

  it('accepts a timeline with no presentation as the legacy acceptance: legacy selector, nothing published', async () => {
    const { replay } = await twoWrites();
    const mounted = mountOpen();
    send(
      mounted,
      commit({ replay: { ...replay, durableDocument: null, durableStatus: 'unavailable' }, presentation: null })
    );
    const state = mounted.store();
    expect(state.renderSelector.source).toBe('legacy');
    expect(state.durablePresentation.status).toBe('unpublished');
    expect(state.durableRenderProjection).toBeNull();
    expect(state.historyIndex).toBe(0);
    mounted.unmount();
  });

  it('reduces over the latest state: a colour changed after the plan was made survives', async () => {
    const { replay, presentation } = await twoWrites();
    const mounted = mountOpen();
    mounted.dispatch({ type: 'SET_COLOR', payload: '#336699' });
    send(mounted, commit({ replay, presentation }));
    expect(mounted.store().color).toBe('#336699');
    expect(mounted.store().renderSelector.source).toBe('durable');
    mounted.unmount();
  });
});

describe('COMMIT_HISTORY_PLAN while a command holds the page', () => {
  it('is refused unless it is the exact action the command permitted for itself, once', async () => {
    const { replay, presentation } = await twoWrites();
    const mounted = mountOpen();
    const result = mounted.authority.holdOperation('undo');
    if (!('held' in result)) throw new Error(`the operation was refused: ${result.refused}`);
    const operation = result.held;
    const before = mounted.store();

    const own = commit({ replay, presentation });
    send(mounted, own);
    expect(mounted.store(), 'no permit: refused').toBe(before);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('COMMIT_HISTORY_PLAN'));

    send(mounted, commit({ replay, presentation }));
    expect(mounted.store(), 'a look-alike is not the permitted action').toBe(before);

    expect(submitOwnWrite(operation, own)).toBe(true);
    expect(submitOwnWrite(operation, own), 'a permit is given once for an action').toBe(false);
    send(mounted, own);
    expect(mounted.store().renderSelector.source, 'the exact action is admitted').toBe('durable');
    expect(mounted.store().historyIndex).toBe(0);

    const after = mounted.store();
    send(mounted, own);
    expect(mounted.store(), 'spent: the same object is not admitted again').toBe(after);
    operation.release();
    mounted.unmount();
  });

  it('is not permitted by an operation that has ended or was never ready', async () => {
    const { replay, presentation } = await twoWrites();
    const mounted = mountOpen();
    const result = mounted.authority.holdOperation('undo');
    if (!('held' in result)) throw new Error(`the operation was refused: ${result.refused}`);
    const operation = result.held;
    operation.release();
    const own = commit({ replay, presentation });
    expect(submitOwnWrite(operation, own)).toBe(false);
    mounted.unmount();
  });
});
