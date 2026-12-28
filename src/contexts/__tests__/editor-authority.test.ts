import { describe, expect, it } from 'vitest';
import { createEditorAuthority } from '../editor-authority.ts';
import type { DocumentSlice } from '../document-slice.ts';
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

  it('only admits the precise mounted switch action and target, not a copied or changed parked slice', () => {
    const authority = createEditorAuthority();
    authority.bindWorkspace();
    const before = state('a');
    const incoming = { documentId: 'b' } as DocumentSlice;
    const action: Action = { type: 'SWITCH_DOCUMENT', payload: { incoming } };
    expect(authority.admit(action, before, true)).toBe(false);
    const owner = authority.acquire({ kind: 'switch', outgoing: before, incoming, incomingId: 'b' })!;
    expect(owner.delegate({ type: 'SWITCH_DOCUMENT', payload: { incoming: { ...incoming } } }, before)).toBe(false);
    expect(owner.delegate(action, before)).toBe(true);
    expect(authority.admit({ ...action }, before, true)).toBe(false);
    Object.assign(incoming, { documentId: 'c' });
    expect(authority.admit(action, before, true)).toBe(false);
    Object.assign(incoming, { documentId: 'b' });
    expect(authority.admit(action, before, true)).toBe(true);
    expect(authority.admit(action, before, true)).toBe(false);
    owner.release();
    expect(authority.admit(action, before, true)).toBe(false);
  });

  it('distinguishes a spent parked release from accepted retirement, through teardown', () => {
    const authority = createEditorAuthority();
    authority.bindWorkspace();
    const before = state('a');
    const owner = authority.acquire({ kind: 'release-parked', outgoing: before, parkedId: 'b' })!;
    const action: Extract<Action, { type: 'RELEASE_PARKED_DOCUMENT' }> = {
      type: 'RELEASE_PARKED_DOCUMENT',
      payload: { documentId: 'b', receipt: { documentId: 'b' } },
    };
    expect(owner.delegate(action, before)).toBe(true);
    expect(authority.admit(action, before, false)).toBe(true);
    expect(owner.accepted()).toBe(false);
    authority.acceptParkedRelease({ ...action });
    expect(owner.accepted()).toBe(false);
    authority.unmount();
    authority.acceptParkedRelease(action);
    expect(owner.accepted()).toBe(true);
    expect(owner.current()).toBe(false);
    authority.mount();
    expect(authority.admit(action, before, false)).toBe(false);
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
