/**
 * PEWORK-1672 (P6.5 S4e): what a rendered History panel asks, with the photo it was rendered for, over the real Store, workspace,
 * page scope and History runner. A handler of a panel that was rendered for photo A, run after photo B was switched in, or after B was
 * switched away again (A to B to A: the same ids, revision and rows, another activation), is refused as stale before the page is
 * taken; the asks of the render that is live are accepted.
 *
 * Fails if: an ask is made of the live photo at click time instead of the rendered one; the activation epoch, revision or branch of
 * the render is left out of it; the eye does not pin the switched-off state the user saw; or a retained handler keeps following the
 * photo that is live now.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import * as durableCompositor from '../durable-compositor.ts';
import type { DurableComposite } from '../durable-compositor.ts';
import type { EditorAuthority } from '../editor-authority.ts';
import { deriveSetDocumentFrameEntry } from '../history-adapter.ts';
import type { HistoryCommandEnd } from '../history-command.ts';
import { useHistoryCommands } from '../HistoryCommandsContext.tsx';
import type { HistoryAsk } from '../history-intent.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { MaterializedLayer } from '../materialization.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { HistoryCommandsProvider, StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import {
  historyPanelAsks,
  historyStepAsk,
  useHistoryPanelAsks,
  type HistoryPanelAsks,
  type RenderedHistoryPanel,
} from '../useHistoryPanelAsks.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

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
    ...createMockLayer({ id: layerId, pos, order: 0 }),
    bitmap: createMockImageBitmap(pos.width, pos.height),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
  };
}

function composed() {
  const bitmap = createMockImageBitmap(pos.width, pos.height);
  const layers: Record<string, MaterializedLayer> = {
    [layerId]: {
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
    },
  };
  const composite: DurableComposite = {
    bitmap,
    frame,
    layers,
    takeLayers: vi.fn(() => ({ layers, release: vi.fn() })),
    release: vi.fn(),
  };
  return composite;
}

/** One document with an opening row and one accepted crop (the cursor is on it). */
function photo(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers: LayersRecord = { [layerId]: layer() };
  const baseline: HistoryItem = {
    id: `${documentId}-baseline`,
    actionName: OPEN_DOCUMENT_ACTION,
    layerId,
    documentSource: { layers, size, frame },
  };
  const crop: HistoryItem = {
    id: `${documentId}-crop`,
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: frame, nextFrame: cropped },
  };
  return {
    documentId,
    history: [baseline, crop],
    historyIndex: 1,
    updates: {
      layers,
      totalSize: { width: cropped.width, height: cropped.height },
      documentFrame: cropped,
      hasImage: true,
      fileName: `${documentId}.png`,
    },
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <StoreProvider>
      <WorkspaceProvider>
        <HistoryCommandsProvider ui={{ notify, requestRedraw: vi.fn() }}>{children}</HistoryCommandsProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
}
const notify = vi.fn();

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    asks: useHistoryPanelAsks(),
    commands: useHistoryCommands(),
    workspace: useEditorWorkspace(),
  };
}

function open() {
  const hook = renderHook(useHarness, { wrapper: Wrapper });
  const visible = document.createElement('canvas');
  visible.width = cropped.width;
  visible.height = cropped.height;
  act(() => {
    hook.result.current.store.canvasRef.current = visible;
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photo('photo-a') });
  });
  return { hook, visible };
}

const live = (hook: ReturnType<typeof open>['hook']) => hook.result.current.store.getCurrentState();
const authorities = () => created.authorities as EditorAuthority[];

async function press(
  hook: ReturnType<typeof open>['hook'],
  ask: HistoryAsk,
  label = 'Undo'
): Promise<HistoryCommandEnd> {
  let end: HistoryCommandEnd | undefined;
  await act(async () => {
    end = await hook.result.current.commands.press(label, ask).done;
  });
  return end!;
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => composed());
  notify.mockClear();
});

afterEach(() => {
  cleanup();
  for (let i = 0; i < 3 && pageView().hasUnsettledMemory(); i++) pageView().retryUnsettledMemory();
  vi.restoreAllMocks();
  resetOpenPhysicalScopeForTests();
  created.authorities.length = 0;
});

describe('the asks of a rendered panel', () => {
  const panel: RenderedHistoryPanel = {
    documentId: 'doc-a',
    documentRevision: 4,
    branchRevision: 9,
    activationEpoch: 7,
  };

  it('carry the photo, revision, branch and activation they were rendered for, and the row alone', () => {
    const asks = historyPanelAsks(panel);

    expect(asks.jump({ item: { id: 'row-1' } })).toStrictEqual({
      kind: 'jump',
      historyId: 'row-1',
      seenDocumentId: 'doc-a',
      seenDocumentRevision: 4,
      seenBranchRevision: 9,
      seenActivationEpoch: 7,
    });
  });

  it('pin the switched-off state the eye was rendered with, off when nothing is said', () => {
    const asks = historyPanelAsks(panel);

    expect(asks.toggle({ item: { id: 'row-1' } })).toMatchObject({
      kind: 'toggle',
      historyId: 'row-1',
      seenDisabled: false,
    });
    expect(asks.toggle({ item: { id: 'row-1', disabled: false } })).toMatchObject({ seenDisabled: false });
    expect(asks.toggle({ item: { id: 'row-2', disabled: true } })).toMatchObject({
      kind: 'toggle',
      historyId: 'row-2',
      seenDisabled: true,
    });
  });

  it('hold the values and nothing else: the record is frozen, and the panel they came from is not read again', () => {
    const mutable = { ...panel } as { -readonly [K in keyof RenderedHistoryPanel]: RenderedHistoryPanel[K] };
    const asks = historyPanelAsks(mutable);
    mutable.documentId = 'doc-b';
    mutable.activationEpoch = 99;

    expect(Object.isFrozen(asks)).toBe(true);
    expect(asks.jump({ item: { id: 'row-1' } })).toMatchObject({ seenDocumentId: 'doc-a', seenActivationEpoch: 7 });
  });
});

describe('the ask of a keyboard or menu step', () => {
  const view = (historyIndex: number) => ({ history: [{ id: 'r0' }, { id: 'r1' }, { id: 'r2' }], historyIndex });

  it('is the row before or after the cursor of the live photo, with no seen field: nothing was rendered', () => {
    expect(historyStepAsk(view(1), 'undo')).toStrictEqual({ kind: 'jump', historyId: 'r0' });
    expect(historyStepAsk(view(1), 'redo')).toStrictEqual({ kind: 'jump', historyId: 'r2' });
    expect(historyStepAsk(view(2), 'undo')).toStrictEqual({ kind: 'jump', historyId: 'r1' });
  });

  it('is nothing where the legacy step did nothing: no row before the opening one, none after the last', () => {
    expect(historyStepAsk(view(0), 'undo')).toBeNull();
    expect(historyStepAsk(view(2), 'redo')).toBeNull();
    expect(historyStepAsk({ history: [], historyIndex: -1 }, 'undo')).toBeNull();
    expect(historyStepAsk({ history: [], historyIndex: -1 }, 'redo'), 'no row at all').toBeNull();
    expect(historyStepAsk(view(Number.NaN), 'undo'), 'a cursor that is not one').toBeNull();
  });

  it('is read in the tick of the event from the live photo, and pressed as it is', async () => {
    const { hook } = open();
    const ask = historyStepAsk(live(hook), 'undo');

    expect(ask).toStrictEqual({ kind: 'jump', historyId: 'photo-a-baseline' });
    const end = await press(hook, ask!);

    expect(end).toMatchObject({ status: 'published' });
    expect(live(hook).historyIndex).toBe(0);
    expect(historyStepAsk(live(hook), 'undo'), 'at the opening row there is nothing to undo').toBeNull();
    expect(historyStepAsk(live(hook), 'redo')).toStrictEqual({ kind: 'jump', historyId: 'photo-a-crop' });
  });
});

describe('a rendered panel over the real providers', () => {
  it('names the rendered store and the activation epoch of the workspace, and a press of it is accepted', async () => {
    const { hook, visible } = open();
    const { documentId, documentRevision, branchRevision } = live(hook);
    const epoch = hook.result.current.workspace.workspace.getSnapshot().activationEpoch;

    const ask = hook.result.current.asks.jump({ item: { id: 'photo-a-baseline' } });

    expect(ask).toMatchObject({
      seenDocumentId: documentId,
      seenDocumentRevision: documentRevision,
      seenBranchRevision: branchRevision,
      seenActivationEpoch: epoch,
    });
    const end = await press(hook, ask);
    expect(end).toMatchObject({ status: 'published' });
    expect(live(hook).historyIndex).toBe(0);
    expect([visible.width, visible.height]).toEqual([frame.width, frame.height]);
    expect(notify).not.toHaveBeenCalled();
  });

  /** The holds the authorities are asked for, counted: none may be taken for a stale panel. */
  const holds = () => {
    const spies = authorities().map((authority) => vi.spyOn(authority, 'holdOperation'));
    expect(spies.length, 'an authority was captured, so that a count of zero means something').toBeGreaterThan(0);
    return () => spies.reduce((taken, spy) => taken + spy.mock.calls.length, 0);
  };
  const seenBy = (asks: HistoryPanelAsks) => asks.jump({ item: { id: 'any-row' } });

  it('is refused as stale, before the page is taken, when the photo was replaced since the panel was rendered (another revision)', async () => {
    const { hook } = open();
    const retained = hook.result.current.asks;
    const taken = holds();
    // The same photo replaced in place: its revision moves, and the branch of its timeline is the opening one again.
    act(() => {
      hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photo('photo-a') });
    });
    const now = live(hook);
    expect(now.documentRevision).not.toBe(seenBy(retained).seenDocumentRevision);
    expect(now.branchRevision, 'only the revision moved').toBe(seenBy(retained).seenBranchRevision);

    const end = await press(hook, retained.jump({ item: { id: 'photo-a-baseline' } }));

    expect(end).toMatchObject({ status: 'refused', reason: 'stale' });
    expect(notify).toHaveBeenCalledWith('stale');
    expect(taken(), 'no page was taken').toBe(0);
    expect(live(hook), 'the timeline did not move').toBe(now);
  });

  it('is refused as stale, before the page is taken, when the timeline branched since the panel was rendered (another branch)', async () => {
    const { hook } = open();
    const retained = hook.result.current.asks;
    const taken = holds();
    // An accepted edit of the same photo: the branch of its timeline moves, the revision does not.
    const uncrop: HistoryItem = {
      id: 'photo-a-uncrop',
      actionName: SET_DOCUMENT_FRAME_ACTION,
      layerId: 'document',
      args: { previousFrame: cropped, nextFrame: frame },
    };
    act(() => {
      hook.result.current.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { documentFrame: frame, totalSize: size },
          historyItem: uncrop,
          durableEntry: deriveSetDocumentFrameEntry(uncrop, cropped),
        },
      });
    });
    const now = live(hook);
    expect(now.documentRevision, 'only the branch moved').toBe(seenBy(retained).seenDocumentRevision);
    expect(now.branchRevision).not.toBe(seenBy(retained).seenBranchRevision);

    const end = await press(hook, retained.jump({ item: { id: 'photo-a-baseline' } }));

    expect(end).toMatchObject({ status: 'refused', reason: 'stale' });
    expect(taken(), 'no page was taken').toBe(0);
    expect(live(hook), 'the timeline did not move').toBe(now);
  });

  it('is refused as stale while another photo is live: a handler of photo A is never read as a command for photo B', async () => {
    const { hook } = open();
    const retained = hook.result.current.asks;
    act(() => {
      expect(hook.result.current.workspace.addPhoto({ label: 'b.png', payload: photo('photo-b') }).ok).toBe(true);
    });
    expect(live(hook).documentId, 'photo B is live').toBe('photo-b');
    const taken = holds();
    const before = live(hook);

    // A row of photo B's own timeline, asked by a panel that was rendered for photo A: the photo it was rendered for decides.
    const end = await press(hook, retained.jump({ item: { id: 'photo-b-baseline' } }));

    expect(end).toMatchObject({ status: 'refused', reason: 'stale' });
    expect(taken(), 'no page was taken').toBe(0);
    expect(live(hook)).toBe(before);
  });

  it('is refused as stale when the same photo was switched away and back: the same ids and rows in another activation', async () => {
    const { hook } = open();
    const retained = hook.result.current.asks;
    act(() => {
      expect(hook.result.current.workspace.addPhoto({ label: 'b.png', payload: photo('photo-b') }).ok).toBe(true);
    });
    const sessions = () => hook.result.current.workspace.workspace.getSnapshot().sessions;
    const idOf = (documentId: string) => sessions().find((session) => session.data.documentId === documentId)!.id;
    expect(live(hook).documentId, 'photo B is live').toBe('photo-b');
    await act(async () => {
      await hook.result.current.workspace.workspace.switchTo(idOf('photo-a'));
    });
    expect(live(hook).documentId, 'photo A is live again').toBe('photo-a');
    const taken = holds();
    const before = live(hook);
    expect(seenBy(retained).seenDocumentId, 'the retained panel is photo A').toBe('photo-a');
    expect(seenBy(retained).seenDocumentRevision, 'the same revision').toBe(before.documentRevision);
    expect(seenBy(retained).seenBranchRevision, 'and the same branch').toBe(before.branchRevision);

    const stale = await press(hook, retained.jump({ item: { id: 'photo-a-baseline' } }));

    expect(stale, 'the retained handler of the earlier activation').toMatchObject({
      status: 'refused',
      reason: 'stale',
    });
    expect(taken(), 'no page was taken').toBe(0);
    expect(live(hook).historyIndex).toBe(before.historyIndex);

    const fresh = await press(hook, hook.result.current.asks.jump({ item: { id: 'photo-a-baseline' } }));

    expect(fresh, 'the panel rendered for this activation').toMatchObject({ status: 'published' });
    expect(live(hook).historyIndex).toBe(0);
  });

  it('follows the activation when it moves: the epoch of the next render is not the epoch of the last', async () => {
    const { hook } = open();
    const before = hook.result.current.asks.jump({ item: { id: 'photo-a-baseline' } }).seenActivationEpoch;
    act(() => {
      expect(hook.result.current.workspace.addPhoto({ label: 'b.png', payload: photo('photo-b') }).ok).toBe(true);
    });

    const after = hook.result.current.asks.jump({ item: { id: 'photo-b-baseline' } });

    expect(after.seenDocumentId).toBe('photo-b');
    expect(after.seenActivationEpoch).toBe(hook.result.current.workspace.workspace.getSnapshot().activationEpoch);
    expect(after.seenActivationEpoch).not.toBe(before);
  });

  it('pins the eye as it was rendered: a row that is not as the user saw it is refused, and one that is is switched', async () => {
    const { hook } = open();
    const crop = live(hook).history[1]!;
    expect(crop.disabled, 'the row is switched on').not.toBe(true);
    // The panel rendered the row as switched OFF; it is ON by the time the click arrives.
    const renderedOff = hook.result.current.asks.toggle({ item: { id: crop.id, disabled: true } });
    const before = live(hook);

    const refused = await press(hook, renderedOff);

    expect(renderedOff.seenDisabled).toBe(true);
    expect(refused, 'the eye of a row that is not as the user saw it').toMatchObject({
      status: 'refused',
      reason: 'stale',
    });
    expect(live(hook), 'not switched either way').toBe(before);

    const asSeen = await press(hook, hook.result.current.asks.toggle({ item: crop }));

    expect(asSeen, 'the eye of the row as it was rendered').toMatchObject({ status: 'published' });
    expect(live(hook).history[1]!.disabled, 'the row is switched off now').toBe(true);
  });
});
