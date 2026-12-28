import type { Action, StoreData } from './StoreContext.tsx';
import { UNINITIALIZED_DOCUMENT_ID } from '../engine/workspace/store-session.ts';

type AddIntent = Readonly<{ kind: 'add'; outgoing: StoreData; incomingId: string }>;
type Intent = AddIntent;
type ActiveOwner = { intent: Intent; delegated?: Action; spent: boolean };

/** The scope is created once for a Store lifetime. A grant is an exact object, not ambient authorization.
 * Logical ownership covers preparation, acceptance and synchronous external delivery; release never grants
 * a subsequent operation the authority of an earlier one. Physical Open custody is still migrated separately. */
export function createEditorAuthority() {
  let live = true;
  let active: ActiveOwner | null = null;

  function acquire(intent: Intent) {
    if (
      !live ||
      active ||
      typeof intent.incomingId !== 'string' ||
      !intent.incomingId.trim() ||
      intent.incomingId === UNINITIALIZED_DOCUMENT_ID ||
      intent.incomingId === intent.outgoing.documentId
    )
      return null;
    const owner: ActiveOwner = { intent: Object.freeze({ ...intent }), spent: false };
    active = owner;
    const current = () => live && active === owner;
    return Object.freeze({
      current,
      delegate(action: Action, state: StoreData): boolean {
        if (!current() || owner.spent || owner.delegated || state !== owner.intent.outgoing) return false;
        if (
          action.type !== 'REPLACE_DOCUMENT' ||
          action.payload.retainOutgoing !== true ||
          action.payload.documentId !== owner.intent.incomingId
        )
          return false;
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
    idle: () => live && active === null,
    /** Store mutation boundary, before any accepted state, allocations or retirement. A copied, stale or already-spent action
     * is not a delegation. Legacy idle actions are still admitted until their command families are migrated. */
    admit(action: Action, state: StoreData, ownerWrite: boolean): boolean {
      const protectedAdd = action.type === 'REPLACE_DOCUMENT' && action.payload.retainOutgoing === true;
      if (!live) return !ownerWrite && !protectedAdd;
      if (!active) return !protectedAdd;
      if (
        protectedAdd &&
        active.delegated === action &&
        !active.spent &&
        active.intent.outgoing === state &&
        action.payload.documentId === active.intent.incomingId
      ) {
        active.spent = true;
        return true;
      }
      return !ownerWrite && !protectedAdd && action.type !== 'RELEASE_PARKED_DOCUMENT';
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
