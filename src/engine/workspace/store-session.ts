/**
 * PEWORK-574 (R1B-STORE, slice 2): the store's live document, seen as a workspace session.
 *
 * `StoreData` already mints a fresh `documentId` (a uuid, never reused, independent of the file name) for every
 * REPLACE_DOCUMENT and carries `documentRevision`, `branchRevision` and `historyIndex`. This module reads them as a session
 * identity without changing the store: it builds the `SessionObservation` and the tokens that `session-identity.ts` compares,
 * from a structural view of the store, with no React and no write path.
 *
 * CONTENT, NOT JUST DOCUMENT. `documentRevision` only moves when the document is replaced or closed, and `branchRevision` only
 * when an append rewrites the timeline. Undo and redo move neither: they move `historyIndex`. So the store data token, which says
 * "the same content" (a close decision, a save acknowledgement), adds `historyIndex` to the data identity and is checked with
 * `checkStoreDataToken`. The store presentation token carries that same content token, because an undo or an append changes the
 * pixels without a new activation. Undo then Redo returns to the same rows at the same cursor, so an earlier token is good
 * again: its result was computed for exactly that content. (Non-history writers such as SET_LAYERS have no production dispatcher; every production content change
 * reaches the store as a history entry or a cursor move.)
 *
 * THE ACTIVATION EPOCH IS THE CALLER'S. A presentation token is refused for a changed activation, and the store cannot tell an
 * activation apart by itself: SWITCH_DOCUMENT reinstates a parked document with the SAME id, revision, branch and cursor, so A to
 * B to A restores every field this module reads. The epoch therefore comes from whoever changes the live document: with a
 * workspace binding that is the registry's `activationEpoch` (`store-workspace.ts` passes it). `SINGLE_SESSION_ACTIVATION_EPOCH`
 * is only valid with NO workspace binding, when nothing dispatches SWITCH_DOCUMENT and the live document can only change by being
 * replaced under a new id.
 *
 * `documentId === 'uninitialized'` (the store before any document) has no session: observation and tokens are null, so a
 * caller must handle "no target" and cannot be handed the placeholder as if it were one.
 */
import {
  captureDataToken,
  capturePresentationToken,
  checkDataToken,
  checkPresentationToken,
  type DataToken,
  type PresentationToken,
  type SessionObservation,
  type TokenCheck,
} from './session-identity.ts';

/** The fields of the store that make up its identity. A structural view, so this file imports no store module. */
export type StoreSessionView = Readonly<{
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
}>;

/** The live document's content identity: the session data token plus the history cursor. */
export type StoreDataToken = Readonly<{ kind: 'store-data'; data: DataToken; historyIndex: number }>;

/**
 * What a canvas result was computed for: the live content (cursor included) in one activation. It holds no generic
 * `PresentationToken`, which `publishIfCurrent` would accept without looking at the cursor.
 */
export type StorePresentationToken = Readonly<{
  kind: 'store-presentation';
  content: StoreDataToken;
  activationEpoch: number;
}>;

/** The epoch for a store with NO workspace binding (see the module comment). Never pass it when a workspace owns activation. */
export const SINGLE_SESSION_ACTIVATION_EPOCH = 1;
export const UNINITIALIZED_DOCUMENT_ID = 'uninitialized';

const hasSession = (state: StoreSessionView): boolean =>
  typeof state.documentId === 'string' && state.documentId.length > 0 && state.documentId !== UNINITIALIZED_DOCUMENT_ID;

const isCursor = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const refuseMalformed = (): TokenCheck => Object.freeze({ ok: false, reason: 'malformed' });

/** The current observation of the store's live session at `activationEpoch`, or null before any document exists. */
export function observeStoreSession(state: StoreSessionView, activationEpoch: number): SessionObservation | null {
  if (!hasSession(state)) return null;
  return Object.freeze({
    sessionId: state.documentId,
    revision: state.documentRevision,
    branchRevision: state.branchRevision,
    closed: false,
    active: true,
    activationEpoch,
  });
}

/** A content token for the store's live document (identity plus history cursor), or null before any document exists. */
export function captureStoreDataToken(state: StoreSessionView): StoreDataToken | null {
  if (!hasSession(state)) return null;
  if (!isCursor(state.historyIndex))
    throw new RangeError(`historyIndex must be a safe integer, got ${state.historyIndex}`);
  return Object.freeze({
    kind: 'store-data',
    data: captureDataToken({
      sessionId: state.documentId,
      revision: state.documentRevision,
      branchRevision: state.branchRevision,
    }),
    historyIndex: state.historyIndex,
  });
}

/**
 * Is the store's live document still the content the token was taken on? The session check first (a different document is
 * `other-session`, a replaced one `revision-changed`, a rewritten timeline `branch-changed`), then the cursor: an undo or redo
 * since the capture is `revision-changed`. Fails closed (`malformed`) on anything that is not a store data token.
 */
export function checkStoreDataToken(token: StoreDataToken | null | undefined, state: StoreSessionView): TokenCheck {
  let data: unknown;
  let cursor: unknown;
  try {
    if (typeof token !== 'object' || token === null || token.kind !== 'store-data') return refuseMalformed();
    data = token.data;
    cursor = token.historyIndex;
  } catch {
    return refuseMalformed();
  }
  if (!isCursor(cursor)) return refuseMalformed();
  // A data token is judged regardless of activation, so the epoch of this observation is irrelevant.
  const check = checkDataToken(data as DataToken, observeStoreSession(state, SINGLE_SESSION_ACTIVATION_EPOCH));
  if (!check.ok) return check;
  if (state.historyIndex !== cursor) return Object.freeze({ ok: false, reason: 'revision-changed' });
  return check;
}

/**
 * A presentation token for the store's live document at `activationEpoch`, or null before any document exists. Check it with
 * `checkStorePresentationToken`.
 */
export function captureStorePresentationToken(
  state: StoreSessionView,
  activationEpoch: number
): StorePresentationToken | null {
  const content = captureStoreDataToken(state);
  if (!content) return null;
  return Object.freeze({
    kind: 'store-presentation',
    content,
    activationEpoch: capturePresentationToken({ ...content.data, activationEpoch }).activationEpoch,
  });
}

/**
 * May a canvas result computed for `token` still be shown? The live content must be what it was computed for
 * (`checkStoreDataToken`, cursor included), in the same activation. `observation` is the current one of the same `state`.
 */
export function checkStorePresentationToken(
  token: StorePresentationToken | null | undefined,
  state: StoreSessionView,
  observation: SessionObservation | null
): TokenCheck {
  let content: StoreDataToken;
  let activationEpoch: number;
  try {
    if (typeof token !== 'object' || token === null || token.kind !== 'store-presentation') return refuseMalformed();
    ({ content, activationEpoch } = token);
  } catch {
    return refuseMalformed();
  }
  const check = checkStoreDataToken(content, state);
  if (!check.ok) return check;
  // The content check proved that the token names this state, so only the activation is left to judge.
  const presentation: PresentationToken = {
    kind: 'presentation',
    sessionId: state.documentId,
    revision: state.documentRevision,
    branchRevision: state.branchRevision,
    activationEpoch,
  };
  return checkPresentationToken(presentation, observation);
}
