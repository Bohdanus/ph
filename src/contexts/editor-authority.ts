import type { Action, StoreData } from './StoreContext.tsx';
import type { DocumentSlice } from './document-slice.ts';
import { UNINITIALIZED_DOCUMENT_ID } from '../engine/workspace/store-session.ts';

type AddIntent = Readonly<{ kind: 'add'; outgoing: StoreData; incomingId: string }>;
type Intent =
  | AddIntent
  | Readonly<{ kind: 'switch'; outgoing: StoreData; incoming: DocumentSlice; incomingId: string }>
  | Readonly<{ kind: 'park' | 'close'; outgoing: StoreData }>
  | Readonly<{ kind: 'release-parked'; outgoing: StoreData; parkedId: string }>;

function validTarget(target: string, outgoing: StoreData): boolean {
  return (
    typeof target === 'string' &&
    !!target.trim() &&
    target !== UNINITIALIZED_DOCUMENT_ID &&
    target !== outgoing.documentId
  );
}

function matches(intent: Intent, action: Action): boolean {
  switch (intent.kind) {
    case 'add':
      return (
        action.type === 'REPLACE_DOCUMENT' &&
        action.payload.retainOutgoing === true &&
        action.payload.documentId === intent.incomingId
      );
    case 'switch':
      return (
        action.type === 'SWITCH_DOCUMENT' &&
        action.payload.incoming === intent.incoming &&
        action.payload.incoming.documentId === intent.incomingId &&
        validTarget(intent.incomingId, intent.outgoing)
      );
    case 'park':
      return action.type === 'PARK_LIVE_DOCUMENT';
    case 'close':
      return action.type === 'CLOSE_LIVE_DOCUMENT';
    case 'release-parked':
      return action.type === 'RELEASE_PARKED_DOCUMENT' && action.payload.documentId === intent.parkedId;
  }
}
type ActiveOwner = { intent: Intent; delegated?: Action; spent: boolean; accepted: boolean };

/** The scope is created once for a Store lifetime. A grant is an exact object, not ambient authorization.
 * Logical ownership covers preparation, acceptance and synchronous external delivery; release never grants
 * a subsequent operation the authority of an earlier one. Physical Open custody is still migrated separately. */
export function createEditorAuthority() {
  let live = true;
  let active: ActiveOwner | null = null;
  let workspaceBound = false;
  const spentParkedReleases = new WeakMap<Action, ActiveOwner>();

  function acquire(intent: Intent) {
    if (!live || active) return null;
    if (intent.kind === 'add' && !validTarget(intent.incomingId, intent.outgoing)) return null;
    if (
      intent.kind === 'switch' &&
      (intent.incoming.documentId !== intent.incomingId || !validTarget(intent.incomingId, intent.outgoing))
    )
      return null;
    if (intent.kind === 'release-parked' && !validTarget(intent.parkedId, intent.outgoing)) return null;
    if ((intent.kind === 'park' || intent.kind === 'close') && intent.outgoing.documentId === UNINITIALIZED_DOCUMENT_ID)
      return null;
    const owner: ActiveOwner = { intent: Object.freeze({ ...intent }), spent: false, accepted: false };
    active = owner;
    const current = () => live && active === owner;
    return Object.freeze({
      current,
      accepted: () => owner.accepted,
      delegate(action: Action, state: StoreData): boolean {
        if (!current() || owner.spent || owner.delegated || state !== owner.intent.outgoing) return false;
        if (!matches(owner.intent, action)) return false;
        owner.delegated = action;
        return true;
      },
      release() {
        if (active === owner) active = null;
      },
    });
  }

  return {
    acquire,
    bindWorkspace() {
      workspaceBound = true;
    },
    idle: () => live && active === null,
    /** Store mutation boundary, before any accepted state, allocations or retirement. A copied, stale or already-spent action
     * is not a delegation. Legacy idle actions are still admitted until their command families are migrated. */
    admit(action: Action, state: StoreData, ownerWrite: boolean): boolean {
      const protectedAdd = action.type === 'REPLACE_DOCUMENT' && action.payload.retainOutgoing === true;
      const topology =
        action.type === 'SWITCH_DOCUMENT' ||
        action.type === 'PARK_LIVE_DOCUMENT' ||
        action.type === 'CLOSE_LIVE_DOCUMENT' ||
        action.type === 'RELEASE_PARKED_DOCUMENT';
      const protectedAction = protectedAdd || (workspaceBound && topology);
      if (!live) return !ownerWrite && !protectedAction;
      if (!active) return !protectedAction;
      if (
        active.delegated === action &&
        !active.spent &&
        active.intent.outgoing === state &&
        matches(active.intent, action)
      ) {
        active.spent = true;
        if (action.type === 'RELEASE_PARKED_DOCUMENT') spentParkedReleases.set(action, active);
        return true;
      }
      return !ownerWrite && !protectedAction && action.type !== 'RELEASE_PARKED_DOCUMENT';
    },
    /** The Store records logical acceptance only after the matching parked identity has actually left its own topology.
     * Spending an action authorizes attempting the transaction; it is not acceptance. */
    acceptParkedRelease(action: Extract<Action, { type: 'RELEASE_PARKED_DOCUMENT' }>) {
      const owner = spentParkedReleases.get(action);
      if (owner?.intent.kind === 'release-parked') {
        spentParkedReleases.delete(action);
        owner.accepted = true;
      }
    },
    mount() {
      live = true;
    },
    unmount() {
      live = false;
      active = null;
    },
  };
}

export type EditorAuthority = ReturnType<typeof createEditorAuthority>;
export type EditorOwner = NonNullable<ReturnType<EditorAuthority['acquire']>>;
