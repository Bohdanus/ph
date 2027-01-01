/**
 * While a semantic command holds the page, in whichever Store it was taken, only the exact write it permitted for itself changes the
 * document or its status (PEWORK-1672, PEMSG-10978, PEMSG-11124, PEMSG-11198). Mounted Stores and the real page scope; the operation
 * is taken through the Store's own editor authority, which the test reads off the provider it creates, because no command takes one
 * yet. The writes are made through the Store's own dispatch, so the guard under test is the lower one: no UI is asked.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import { isAdmittedOperation, type EditorAuthority } from '../editor-authority.ts';
import { deriveSetDocumentFrameEntry } from '../history-adapter.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import {
  beginHeavyResource,
  pageView,
  resetOpenPhysicalScopeForTests,
  openPhysicalScope,
} from '../open-physical-scope.ts';
import {
  FOREGROUND_ACTION_POLICY,
  OPERATION_ACTION_POLICY,
  StoreProvider,
  useStore,
  type PublicAction,
} from '../StoreContext.tsx';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';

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

type Commit = Extract<PublicAction, { type: 'COMMIT_DOCUMENT_EDIT' }>;

const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };
const cropped = { x: 20, y: 10, width: 200, height: 150 };

function blankLayer(id: string, order: number): Layer {
  return {
    ...createMockLayer({ id, order, isBedrock: false, pos: frame }),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: frame },
    tmpCanvas: null,
  };
}

function openPayload(id: string): Extract<PublicAction, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers: LayersRecord = { a: blankLayer('a', 0), b: blankLayer('b', 1) };
  return {
    documentId: id,
    history: [
      { id: `${id}-open`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
    ],
    historyIndex: 0,
    updates: {
      layers,
      activeLayerId: 'a',
      hasImage: true,
      totalSize: size,
      documentFrame: frame,
      fileName: `${id}.png`,
    },
  };
}

function Wrapper({ children }: PropsWithChildren) {
  return (
    <StoreProvider>
      <WorkspaceProvider>{children}</WorkspaceProvider>
    </StoreProvider>
  );
}

/** A mounted Store with a document open and one accepted crop, and the editor authority that its provider created. */
function mountEditor(documentId: string) {
  const before = created.authorities.length;
  const mounted = renderHook(() => useStore(), { wrapper: Wrapper });
  const authority = created.authorities[before] as EditorAuthority;
  const api = () => mounted.result.current;
  const live = () => api()[0].getCurrentState();
  const dispatch = (action: PublicAction) => act(() => api()[1](action));
  dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload(documentId) });
  const item: HistoryItem = {
    id: `${documentId}-crop`,
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: frame, nextFrame: cropped },
  };
  const crop: Commit = {
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { documentFrame: cropped, totalSize: { width: cropped.width, height: cropped.height } },
      historyItem: item,
      durableEntry: deriveSetDocumentFrameEntry(item, frame),
    },
  };
  dispatch(crop);
  return { authority, live, dispatch, documentId };
}
type Editor = ReturnType<typeof mountEditor>;

beforeEach(() => {
  installPixelCanvasElement();
  stubPixelOffscreenCanvas();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  for (let i = 0; i < 3 && pageView().hasUnsettledMemory(); i++) pageView().retryUnsettledMemory();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOpenPhysicalScopeForTests();
  created.authorities.length = 0;
});

function held(editor: Editor, label = 'undo') {
  const result = editor.authority.holdOperation(label);
  if (!('held' in result)) throw new Error(`the operation was refused: ${result.refused}`);
  return result.held;
}

/** One write of each family that the policy refuses, and the colour write that it leaves alone. */
function writes(editor: Editor) {
  const crop2: Commit = {
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { documentFrame: frame, totalSize: size },
      historyItem: { id: 'late-edit', actionName: SET_DOCUMENT_FRAME_ACTION, layerId: 'document', args: {} },
    },
  };
  const attempts: Array<{ name: string; action: PublicAction; changed: () => unknown }> = [
    {
      name: 'a file name',
      action: { type: 'SET_FILE_NAME', payload: 'other.png' },
      changed: () => editor.live().fileName,
    },
    { name: 'a document edit', action: crop2, changed: () => editor.live().history.length },
    {
      name: 'the active layer',
      action: { type: 'SET_ACTIVE_LAYER', payload: 'b' },
      changed: () => editor.live().activeLayerId,
    },
    { name: 'the tool', action: { type: 'SET_TOOL_NAME', payload: 'brush' }, changed: () => editor.live().toolName },
    {
      name: 'a selection draft',
      action: { type: 'START_SELECTION_DRAFT', payload: undefined as never },
      changed: () => editor.live().selectionDraft,
    },
    {
      name: 'the durable status',
      action: { type: 'SET_DURABLE_STATUS', payload: { status: 'unavailable', diagnostics: [] } },
      changed: () => editor.live().durableStatus,
    },
    {
      name: 'the selection clipboard',
      action: { type: 'SET_SELECTION_CLIPBOARD', payload: null },
      changed: () => editor.live().selectionClipboard,
    },
  ];
  return attempts;
}

describe('the writes that are not the command’s own, while it holds the page', () => {
  it('refuses each of them, leaves the document as it was, and leaves the colours responsive', () => {
    const editor = mountEditor('admission-active');
    const operation = held(editor);
    expect(pageView().operationHeld()).toBe(true);

    for (const { name, action, changed } of writes(editor)) {
      const before = changed();
      const stateBefore = editor.live();
      editor.dispatch(action);
      expect(changed(), `${name} did not land`).toEqual(before);
      expect(editor.live(), `${name} left the state object as it was`).toBe(stateBefore);
    }
    editor.dispatch({ type: 'SET_COLOR', payload: '#123456' });
    expect(editor.live().color, 'a colour belongs to no document').toBe('#123456');
    operation.release();
  });

  it('refuses them while the command still waits for an earlier optional holder, too', () => {
    const editor = mountEditor('admission-pending');
    const earlier = openPhysicalScope().holdHeavy('background presentation', { optional: true });
    const operation = held(editor);
    expect(operation.pending()).toBe(true);

    for (const { name, action, changed } of writes(editor)) {
      const before = changed();
      editor.dispatch(action);
      expect(changed(), `${name} did not land while waiting`).toEqual(before);
    }
    editor.dispatch({ type: 'SWAP_COLORS' });
    expect(editor.live().color).not.toBe('#000000');
    operation.release();
    earlier?.();
  });

  it('admits them again once the command has ended, and a waiting command that was released leaves the earlier holder alone', () => {
    const editor = mountEditor('admission-released');
    const earlier = openPhysicalScope().holdHeavy('background presentation', { optional: true });
    const operation = held(editor);
    operation.release();
    expect(pageView().operationHeld()).toBe(false);
    expect(pageView().heavyHeld(), 'the earlier holder is still there').toBe(true);
    earlier?.();

    editor.dispatch({ type: 'SET_FILE_NAME', payload: 'renamed.png' });
    expect(editor.live().fileName).toBe('renamed.png');
  });

  it('keeps refusing the writes that are not its own while a cancelled command still drains a child, and admits them after', () => {
    const editor = mountEditor('admission-draining');
    const operation = held(editor);
    const child = beginHeavyResource(operation.owner);
    expect(child).not.toBeNull();
    child?.start();
    operation.release();
    expect(operation.permit({ type: 'SET_FILE_NAME', payload: 'late.png' }), 'the old command issues nothing').toBe(
      false
    );
    expect(pageView().operationHeld()).toBe(true);

    for (const { name, action, changed } of writes(editor)) {
      const before = changed();
      const stateBefore = editor.live();
      editor.dispatch(action);
      expect(changed(), `${name} did not land while the child drains`).toEqual(before);
      expect(editor.live(), `${name} left the state object as it was`).toBe(stateBefore);
    }
    editor.dispatch({ type: 'SET_COLOR', payload: '#654321' });
    expect(editor.live().color, 'a colour belongs to no document').toBe('#654321');

    child?.finish();
    expect(pageView().operationHeld()).toBe(false);
    editor.dispatch({ type: 'SET_FILE_NAME', payload: 'after-drain.png' });
    expect(editor.live().fileName).toBe('after-drain.png');
  });

  it('refuses the writes of another Store of the same page: the page is one', () => {
    const first = mountEditor('admission-first');
    const second = mountEditor('admission-second');
    const operation = held(first);

    second.dispatch({ type: 'SET_FILE_NAME', payload: 'second-renamed.png' });
    expect(second.live().fileName).toBe('admission-second.png');
    operation.release();
    second.dispatch({ type: 'SET_FILE_NAME', payload: 'second-renamed.png' });
    expect(second.live().fileName).toBe('second-renamed.png');
  });

  it('refuses a raw adoption of rasters (a publication of the document); a colour and a save receipt are not asked about it', () => {
    const editor = mountEditor('admission-adopt');
    const operation = held(editor);
    editor.dispatch({ type: 'ADOPT_LAYER_BITMAPS', payload: { bitmaps: [] } } as unknown as PublicAction);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('ADOPT_LAYER_BITMAPS'));
    operation.release();
  });
});

describe('the one write that the command permits for itself', () => {
  it('lets the exact action through once, and nothing equal to it, and nothing after the command ended', () => {
    const editor = mountEditor('permit-exact');
    const operation = held(editor);
    expect(operation.pending()).toBe(false);

    const own: PublicAction = { type: 'SET_FILE_NAME', payload: 'own.png' };
    const next: PublicAction = { type: 'SET_FILE_NAME', payload: 'next.png' };
    expect(operation.permit(own as never)).toBe(true);
    editor.dispatch({ type: 'SET_FILE_NAME', payload: 'look-alike.png' });
    expect(editor.live().fileName, 'a look-alike is not the permitted action').toBe('permit-exact.png');
    editor.dispatch(own);
    expect(editor.live().fileName, 'the exact action is admitted').toBe('own.png');

    expect(operation.permit(next as never)).toBe(true);
    editor.dispatch(next);
    expect(editor.live().fileName).toBe('next.png');
    editor.dispatch(own);
    expect(editor.live().fileName, 'the first one is spent: the same object is not admitted again').toBe('next.png');

    const late: PublicAction = { type: 'SET_FILE_NAME', payload: 'late.png' };
    expect(operation.permit(late as never)).toBe(true);
    operation.release();
    editor.dispatch(late);
    expect(editor.live().fileName, 'after the command ended it is an ordinary write, admitted as one').toBe('late.png');
  });

  it('does not outlive its command: a permit that was never used is no grant to a later command of any Store', () => {
    const first = mountEditor('permit-lived-first');
    const second = mountEditor('permit-lived-second');

    // The same Store, a second command: the permit of the first one was never spent.
    const unspent: PublicAction = { type: 'SET_FILE_NAME', payload: 'unspent.png' };
    const firstCommand = held(first);
    expect(firstCommand.permit(unspent as never)).toBe(true);
    firstCommand.release();
    const secondCommand = held(first);
    first.dispatch(unspent);
    expect(first.live().fileName, 'a new command begins with no permit').toBe('permit-lived-first.png');
    secondCommand.release();

    // Another Store's command now holds the page, and this Store's old command is over.
    const old: PublicAction = { type: 'SET_FILE_NAME', payload: 'old.png' };
    const ended = held(first);
    expect(ended.permit(old as never)).toBe(true);
    ended.release();
    const elsewhere = held(second);
    first.dispatch(old);
    expect(first.live().fileName, 'its permit died with it').toBe('permit-lived-first.png');
    elsewhere.release();
  });

  it('is refused while the promotion is being judged and after it failed on a debt, even once the debt has settled', async () => {
    const editor = mountEditor('permit-judged');
    const earlier = openPhysicalScope().holdHeavy('background presentation', { optional: true });
    const operation = held(editor);
    earlier?.();
    expect(operation.pending(), 'promoted').toBe(false);

    const judging: PublicAction = { type: 'SET_FILE_NAME', payload: 'judging.png' };
    expect(operation.permit(judging as never), 'promoted and not yet judged is not ready').toBe(false);
    editor.dispatch(judging);
    expect(editor.live().fileName).toBe('permit-judged.png');
    await act(async () => {
      for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    });
    expect(operation.ready()).toBe(true);
    const ready: PublicAction = { type: 'SET_FILE_NAME', payload: 'ready.png' };
    expect(operation.permit(ready as never)).toBe(true);
    editor.dispatch(ready);
    expect(editor.live().fileName).toBe('ready.png');
    operation.release();

    // A promotion that fails on a debt: the permit is refused, and stays refused after the debt settled.
    let settles = false;
    const behind = openPhysicalScope().holdHeavy('background presentation', { optional: true });
    const failing = held(editor);
    expect(failing.pending()).toBe(true);
    // The debt arises while it waits, so that the promotion finds it.
    pageView().retire({}, () => settles);
    behind?.();
    await act(async () => {
      for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    });
    expect(failing.ready(), 'the promotion failed on a debt').toBe(false);
    const refused: PublicAction = { type: 'SET_FILE_NAME', payload: 'refused.png' };
    expect(failing.permit(refused as never)).toBe(false);
    settles = true;
    pageView().retryUnsettledMemory();
    expect(failing.permit(refused as never), 'a failed intent stays failed').toBe(false);
    editor.dispatch(refused);
    expect(editor.live().fileName).toBe('ready.png');
    failing.release();
  });

  it('is refused while the command waits', () => {
    const editor = mountEditor('permit-waiting');
    const earlier = openPhysicalScope().holdHeavy('background presentation', { optional: true });
    const operation = held(editor);
    expect(operation.pending()).toBe(true);

    const early: PublicAction = { type: 'SET_FILE_NAME', payload: 'early.png' };
    expect(operation.permit(early as never), 'not granted the page yet').toBe(false);
    editor.dispatch(early);
    expect(editor.live().fileName).toBe('permit-waiting.png');
    operation.release();
    earlier?.();
  });

  it('is given once ever for an exact action object: not again while it waits, not after it was spent, and a fresh action is permitted', () => {
    const editor = mountEditor('permit-once-ever');
    const operation = held(editor);
    const own: PublicAction = { type: 'SET_FILE_NAME', payload: 'own.png' };
    const next: PublicAction = { type: 'SET_FILE_NAME', payload: 'next.png' };

    expect(operation.permit(own as never)).toBe(true);
    expect(operation.permit(own as never), 'not a second time while it waits').toBe(false);
    editor.dispatch(own);
    expect(editor.live().fileName).toBe('own.png');

    expect(operation.permit(own as never), 'not after it was spent').toBe(false);
    expect(editor.authority.takePermit(own as never), 'and the Store has nothing to spend for it').toBe(false);
    expect(operation.permit(next as never), 'a fresh action is').toBe(true);
    editor.dispatch(next);
    expect(editor.live().fileName).toBe('next.png');

    editor.dispatch(own);
    expect(
      editor.live().fileName,
      'the spent object is an ordinary write, refused while the command holds the page'
    ).toBe('next.png');
    operation.release();
  });

  it('is no grant in another Store of the page: the Store that issued it is the one that spends it', () => {
    const first = mountEditor('permit-first');
    const second = mountEditor('permit-second');
    const operation = held(first);
    const foreign: PublicAction = { type: 'SET_FILE_NAME', payload: 'foreign.png' };
    expect(operation.permit(foreign as never)).toBe(true);

    second.dispatch(foreign);
    expect(second.live().fileName, 'refused in the Store that holds no command').toBe('permit-second.png');
    first.dispatch(foreign);
    expect(first.live().fileName, 'and admitted, once, in the Store whose command it is').toBe('foreign.png');
    operation.release();
  });

  it('cannot be issued by a command that ended, or by a retained continuation of it, under its successor (same Store)', () => {
    const editor = mountEditor('permit-successor');
    const a = held(editor);
    a.release();
    const b = held(editor);
    expect(b.ready()).toBe(true);

    const stale: PublicAction = { type: 'SET_FILE_NAME', payload: 'stale.png' };
    expect(a.permit(stale as never), 'the ended command issues nothing while its successor holds the page').toBe(false);
    editor.dispatch(stale);
    expect(editor.live().fileName).toBe('permit-successor.png');

    const own: PublicAction = { type: 'SET_FILE_NAME', payload: 'b-own.png' };
    expect(b.permit(own as never), 'the successor issues its own').toBe(true);
    editor.dispatch(own);
    expect(editor.live().fileName).toBe('b-own.png');
    b.release();
  });

  it('cannot be issued by a command of an earlier lifetime of the Store under a command of the next one', () => {
    const editor = mountEditor('permit-remounted');
    const a = held(editor);
    editor.authority.unmount();
    expect(a.isHeld(), 'the unmount ended it').toBe(false);
    editor.authority.mount();
    const b = held(editor);

    const stale: PublicAction = { type: 'SET_FILE_NAME', payload: 'stale-remount.png' };
    expect(a.permit(stale as never)).toBe(false);
    editor.dispatch(stale);
    expect(editor.live().fileName).toBe('permit-remounted.png');
    const own: PublicAction = { type: 'SET_FILE_NAME', payload: 'b-remount.png' };
    expect(b.permit(own as never)).toBe(true);
    editor.dispatch(own);
    expect(editor.live().fileName).toBe('b-remount.png');
    b.release();
  });
});

describe('the operation, asked whether it is the current, ready one (PEMSG-11349)', () => {
  it('admits while it holds the page and was judged ready, and only then: not after it ended, not under its successor, not after an unmount', () => {
    const editor = mountEditor('admits-lifetime');
    const a = held(editor);
    expect(a.ready()).toBe(true);
    expect(a.admits()).toBe(true);
    expect(isAdmittedOperation(a)).toBe(true);

    a.release();
    expect(a.admits(), 'ended').toBe(false);
    expect(isAdmittedOperation(a)).toBe(false);

    const b = held(editor);
    expect(b.admits()).toBe(true);
    expect(a.admits(), 'its successor holds the page').toBe(false);
    editor.authority.unmount();
    expect(b.admits(), 'the unmount ended it').toBe(false);
    editor.authority.mount();
    const c = held(editor);
    expect(c.admits()).toBe(true);
    expect(b.admits(), 'a command of the earlier lifetime').toBe(false);
    c.release();
  });

  it('is not admitted while it waits for an earlier holder, nor while the promotion is being judged', async () => {
    const editor = mountEditor('admits-waiting');
    const earlier = openPhysicalScope().holdHeavy('background presentation', { optional: true });
    const operation = held(editor);
    expect(operation.pending()).toBe(true);
    expect(operation.admits(), 'waiting').toBe(false);
    expect(isAdmittedOperation(operation)).toBe(false);

    earlier?.();
    expect(operation.pending(), 'promoted').toBe(false);
    expect(operation.admits(), 'promoted and not yet judged').toBe(false);
    await act(async () => {
      for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    });
    expect(operation.admits()).toBe(true);
    operation.release();
  });

  it('is believed by the Store that issued it and by no other Store, a genuine one of the same page included', () => {
    const first = mountEditor('owns-first');
    const second = mountEditor('owns-second');
    const operation = held(first);

    expect(first.authority.ownsReadyOperation(operation)).toBe(true);
    expect(second.authority.ownsReadyOperation(operation), 'the operation of another Store').toBe(false);
    expect(isAdmittedOperation(operation), 'which the module-wide question cannot tell').toBe(true);
    expect(first.authority.ownsReadyOperation({ ...operation }), 'a copy').toBe(false);
    expect(first.authority.ownsReadyOperation({ admits: () => true, permit: () => true }), 'the same methods').toBe(
      false
    );
    expect(
      first.authority.ownsReadyOperation(() => true),
      'a callback'
    ).toBe(false);
    expect(first.authority.ownsReadyOperation(null)).toBe(false);

    operation.release();
    expect(first.authority.ownsReadyOperation(operation), 'and not once it ended').toBe(false);
  });

  it('is told apart from a look-alike: a copy, an object with the same methods and a callback are no operation', () => {
    const editor = mountEditor('admits-lookalike');
    const operation = held(editor);
    expect(operation.admits()).toBe(true);

    expect(isAdmittedOperation({ ...operation }), 'a copy of it').toBe(false);
    expect(isAdmittedOperation({ admits: () => true, permit: () => true }), 'the same methods').toBe(false);
    expect(
      isAdmittedOperation(() => true),
      'a callback'
    ).toBe(false);
    expect(isAdmittedOperation(null)).toBe(false);
    expect(isAdmittedOperation(undefined)).toBe(false);
    operation.release();
  });
});

describe('the policy table', () => {
  it('refuses every kind that the foreground policy calls an owner write, and lists the rest it leaves open', () => {
    const open = Object.entries(OPERATION_ACTION_POLICY)
      .filter(([, kind]) => kind !== 'refused')
      .map(([type]) => type)
      .sort();
    expect(open).toEqual(
      [
        'ADOPT_LAYER_BITMAPS',
        'APPLY_SAVE_RECEIPT',
        'PROMOTE_LAYER_PRESENTATIONS',
        'RELEASE_PARKED_DOCUMENT',
        'RESET_COLORS',
        'SET_BACKGROUND_COLOR',
        'SET_COLOR',
        'SET_DURABLE_PRESENTATION',
        'SWAP_COLORS',
      ].sort()
    );
    for (const [type, kind] of Object.entries(FOREGROUND_ACTION_POLICY)) {
      if (kind === 'owner') {
        expect(OPERATION_ACTION_POLICY[type as keyof typeof OPERATION_ACTION_POLICY], `${type} is an owner write`).toBe(
          'refused'
        );
      }
    }
    expect(OPERATION_ACTION_POLICY.ADOPT_LAYER_BITMAPS).toBe('leased');
  });
});
