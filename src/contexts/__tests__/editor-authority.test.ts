import { describe, expect, it } from 'vitest';
import { createEditorAuthority } from '../editor-authority.ts';
import type { Action, StoreData } from '../StoreContext.tsx';

const state = (documentId: string): StoreData => ({ documentId }) as StoreData;
const replacement = (documentId: string): Action => ({
  type: 'REPLACE_DOCUMENT',
  payload: { documentId, retainOutgoing: true, updates: {}, history: [] },
});
const edit: Action = { type: 'SET_FILE_NAME', payload: 'rename' };

describe('editor lifetime logical authority', () => {
  it('refuses an unissued retaining mutation even with no current owner', () => {
    const authority = createEditorAuthority();
    expect(authority.admit(replacement('b'), state('a'), true)).toBe(false);
    expect(authority.admit(edit, state('a'), true)).toBe(true);
    const before = state('a');
    expect(authority.acquire({ kind: 'add', outgoing: before, incomingId: 'a' })).toBeNull();
    expect(authority.acquire({ kind: 'add', outgoing: before, incomingId: 'uninitialized' })).toBeNull();
  });

  it('binds delegation to exact outgoing state, intended target, actual action and issuing lifetime', () => {
    const authority = createEditorAuthority();
    const foreign = createEditorAuthority();
    const before = state('a');
    const owner = authority.acquire({ kind: 'add', outgoing: before, incomingId: 'b' })!;
    const action = replacement('b');
    expect(authority.acquire({ kind: 'add', outgoing: before, incomingId: 'c' })).toBeNull();
    expect(owner.delegate(replacement('c'), before)).toBe(false);
    expect(owner.delegate(action, state('a'))).toBe(false);
    expect(owner.delegate(action, before)).toBe(true);
    expect(owner.delegate(replacement('b'), before)).toBe(false);
    expect(authority.admit(edit, before, true)).toBe(false);
    expect(authority.admit({ ...action }, before, true)).toBe(false);
    expect(foreign.admit(action, before, true)).toBe(false);
    expect(authority.admit(action, state('a'), true)).toBe(false);
    expect(authority.admit(action, before, true)).toBe(true);
    expect(authority.admit(action, before, true)).toBe(false);
    // Spending the publication does not release the command during external delivery.
    expect(authority.admit(edit, state('b'), true)).toBe(false);
    expect(authority.idle()).toBe(false);
    owner.release();
    expect(authority.admit(action, before, true)).toBe(false);
    expect(authority.admit(edit, state('b'), true)).toBe(true);
  });

  it('refuses a correctly issued action if its target is changed before dispatch', () => {
    const authority = createEditorAuthority();
    const before = state('a');
    const intent = { kind: 'add' as const, outgoing: before, incomingId: 'b' };
    const owner = authority.acquire(intent)!;
    const action = replacement('b') as Extract<Action, { type: 'REPLACE_DOCUMENT' }>;
    expect(owner.delegate(action, before)).toBe(true);
    intent.incomingId = 'c';
    action.payload.documentId = 'c';
    expect(authority.admit(action, before, true)).toBe(false);
    owner.release();
  });

  it('revokes an old owner on teardown and cannot release a successor on mount', () => {
    const authority = createEditorAuthority();
    const before = state('a');
    const owner = authority.acquire({ kind: 'add', outgoing: before, incomingId: 'b' })!;
    const action = replacement('b');
    expect(owner.delegate(action, before)).toBe(true);
    authority.unmount();
    expect(owner.current()).toBe(false);
    expect(authority.admit(action, before, true)).toBe(false);
    expect(authority.acquire({ kind: 'add', outgoing: before, incomingId: 'b' })).toBeNull();
    authority.mount();
    const successor = authority.acquire({ kind: 'add', outgoing: before, incomingId: 'c' })!;
    owner.release();
    expect(successor.current()).toBe(true);
    expect(authority.admit(action, before, true)).toBe(false);
    const newAction = replacement('c');
    expect(successor.delegate(newAction, before)).toBe(true);
    expect(authority.admit(newAction, before, true)).toBe(true);
    successor.release();
    expect(authority.idle()).toBe(true);
  });
});

describe('common topology command plans', () => {
  const incoming = (documentId: string) => ({ documentId }) as import('../document-slice.ts').DocumentSlice;
  const switchAction = (slice: ReturnType<typeof incoming>): Action => ({
    type: 'SWITCH_DOCUMENT',
    payload: { incoming: slice },
  });
  const retire = (documentId: string): Action => ({
    type: 'RELEASE_PARKED_DOCUMENT',
    payload: { documentId, receipt: { documentId } },
  });

  it('refuses every idle raw topology mutation and a foreign Store state at acquisition', () => {
    const before = state('a');
    const authority = createEditorAuthority(() => before);
    expect(authority.acquire({ kind: 'switch', outgoing: state('a'), incoming: incoming('b') })).toBeNull();
    for (const action of [
      switchAction(incoming('b')),
      { type: 'PARK_LIVE_DOCUMENT' },
      { type: 'CLOSE_LIVE_DOCUMENT' },
      retire('b'),
    ] satisfies Action[])
      expect(authority.admit(action, before, true)).toBe(false);
  });

  it('requires exact parked slice identity, even with a matching Switch owner', () => {
    const before = state('a'),
      target = incoming('b');
    const authority = createEditorAuthority();
    const owner = authority.acquire({ kind: 'switch', outgoing: before, incoming: target })!;
    expect(owner.delegate(switchAction({ ...target }), before)).toBe(false);
    expect(owner.delegate(retire('b'), before)).toBe(false);
    const action = switchAction(target);
    expect(owner.delegate(action, before)).toBe(true);
    expect(authority.admit(switchAction(target), before, true)).toBe(false);
    Object.assign(target, { documentId: 'c' });
    expect(authority.admit(action, before, true)).toBe(false);
    Object.assign(target, { documentId: 'b' });
    expect(authority.admit(action, before, true)).toBe(true);
    authority.complete(action, state('b'));
    expect(owner.completed(action)).toBe(true);
    expect(authority.admit(action, before, true)).toBe(false);
    owner.release();
  });

  it('retains the lower Store acceptance fact after owner revocation without granting another step', () => {
    const before = state('b');
    const authority = createEditorAuthority();
    const owner = authority.acquire({ kind: 'close', outgoing: before, targetId: 'a', transition: 'parked' })!;
    const action = retire('a');
    expect(owner.delegate(action, before)).toBe(true);
    expect(authority.admit(action, before, false)).toBe(true);
    authority.complete({ ...action }, before, true);
    expect(owner.completed(action)).toBe(false);
    authority.unmount();
    authority.complete(action, before, true);
    expect(owner.completed(action)).toBe(true);
    expect(owner.current()).toBe(false);
    authority.mount();
    expect(owner.delegate(retire('a'), before)).toBe(false);
    expect(authority.admit(action, before, false)).toBe(false);
  });

  it('does not authorize retirement until the same owner has actually accepted its planned Switch', () => {
    const before = state('a'),
      target = incoming('b');
    const authority = createEditorAuthority();
    const owner = authority.acquire({
      kind: 'close',
      outgoing: before,
      targetId: 'a',
      transition: { incoming: target },
    })!;
    const action = switchAction(target),
      close = retire('a');
    expect(owner.delegate(close, before)).toBe(false);
    expect(owner.delegate(action, before)).toBe(true);
    expect(authority.admit(action, before, true)).toBe(true);
    authority.complete(action, before);
    expect(owner.completed(action)).toBe(false);
    expect(owner.delegate(close, state('b'))).toBe(false);
    const after = state('b');
    authority.complete(action, after);
    expect(owner.completed(action)).toBe(true);
    expect(owner.delegate(retire('b'), after)).toBe(false);
    expect(owner.delegate(close, state('b'))).toBe(false);
    expect(owner.delegate(close, after)).toBe(true);
    expect(authority.admit(retire('a'), after, false)).toBe(false);
    expect(authority.admit(close, after, false)).toBe(true);
    authority.complete(close, after);
    expect(owner.completed(close)).toBe(false);
    authority.complete(close, after, true);
    expect(owner.completed(close)).toBe(true);
    owner.release();
    expect(authority.idle()).toBe(true);
  });
});
