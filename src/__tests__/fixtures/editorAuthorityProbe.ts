/**
 * White-box Store fixture only. Tests of reducer/disposal mechanisms can issue the real authority's exact
 * action grant without mounting the Workspace UI. This does not bypass the Store gate, expose the root
 * in production, or make a raw public call authorized. Mounted semantic-policy tests must use the
 * actual Workspace commands, never this fixture.
 */
import { afterEach } from 'vitest';
import type { Action, StoreData, StoreDispatch } from '../../contexts/StoreContext.tsx';
import type { EditorAuthority, EditorIntent } from '../../contexts/editor-authority.ts';

const roots: Array<{ read?: () => StoreData; authority: EditorAuthority }> = [];
afterEach(() => {
  roots.length = 0;
});

export function observeEditorAuthorityFactory(actual: typeof import('../../contexts/editor-authority.ts')) {
  return {
    ...actual,
    createEditorAuthority(read?: () => StoreData) {
      const authority = actual.createEditorAuthority(read);
      const probe = { read, authority };
      roots.push(probe);
      return {
        ...authority,
        mount(read?: () => StoreData) {
          if (read) probe.read = read;
          authority.mount(read);
        },
      };
    },
  };
}

function intentFor(action: Action, outgoing: StoreData): EditorIntent | null {
  switch (action.type) {
    case 'REPLACE_DOCUMENT':
      return action.payload.retainOutgoing === true
        ? { kind: 'add', outgoing, incomingId: action.payload.documentId }
        : null;
    case 'SWITCH_DOCUMENT':
      return { kind: 'switch', outgoing, incoming: action.payload.incoming };
    case 'PARK_LIVE_DOCUMENT':
      return { kind: 'close', outgoing, targetId: outgoing.documentId, transition: 'park' };
    case 'CLOSE_LIVE_DOCUMENT':
      return { kind: 'close', outgoing, targetId: outgoing.documentId, transition: 'last' };
    case 'RELEASE_PARKED_DOCUMENT':
      return { kind: 'close', outgoing, targetId: action.payload.documentId, transition: 'parked' };
    default:
      return null;
  }
}

/** Explicit internal mutation harness; keep the original dispatch for bypass/authorization assertions. */
export function withFixtureTopology(read: () => StoreData, dispatch: StoreDispatch): StoreDispatch {
  return (action) => {
    const state = read();
    const intent = intentFor(action, state);
    if (!intent) return dispatch(action);
    const authority = [...roots].reverse().find((root) => root.read?.() === state && root.authority.idle())?.authority;
    if (!authority) return dispatch(action);
    const owner = authority.acquire(intent);
    try {
      owner?.delegate(action, state);
      dispatch(action);
    } finally {
      owner?.release();
    }
  };
}
