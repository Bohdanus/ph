/**
 * PEWORK-574 (R1B-STORE, slice 2): today's single document, seen as the one session of the workspace.
 *
 * `StoreData` already mints a fresh `documentId` (a uuid, never reused, independent of the file name) for every
 * REPLACE_DOCUMENT and carries `documentRevision` and `branchRevision`. In single-photo mode that triple IS a session
 * identity, so this module reads it as one without changing the store: it builds the `SessionObservation` and the
 * data/presentation tokens that `session-identity.ts` compares, from a structural view of the store, with no React and
 * no write path.
 *
 * Why the activation epoch is the constant 1. A presentation token is refused for a changed activation, and in single
 * photo mode the active session can only change by replacing the document, which changes the id: a token captured on
 * the old document is refused as `other-session` before the epoch is looked at. A round trip A to B to A cannot
 * happen with one document (ids are not reused). The multi-photo registry (`session-registry.ts`) owns a real epoch
 * once a second photo exists; until then a counter here would carry no information.
 *
 * `documentId === 'uninitialized'` (the store before any document) has no session: observation and tokens are null, so a
 * caller must handle "no target" and cannot be handed the placeholder as if it were one.
 */
import {
  captureDataToken,
  capturePresentationToken,
  type DataToken,
  type PresentationToken,
  type SessionObservation,
} from './session-identity.ts';

/** The three fields of the store that make up its identity. A structural view, so this file imports no store module. */
export type StoreSessionView = Readonly<{
  documentId: string;
  documentRevision: number;
  branchRevision: number;
}>;

export const SINGLE_SESSION_ACTIVATION_EPOCH = 1;
export const UNINITIALIZED_DOCUMENT_ID = 'uninitialized';

const hasSession = (state: StoreSessionView): boolean =>
  typeof state.documentId === 'string' && state.documentId.length > 0 && state.documentId !== UNINITIALIZED_DOCUMENT_ID;

/** The current observation of the store's one session, or null before any document exists. */
export function observeStoreSession(state: StoreSessionView): SessionObservation | null {
  if (!hasSession(state)) return null;
  return Object.freeze({
    sessionId: state.documentId,
    revision: state.documentRevision,
    branchRevision: state.branchRevision,
    closed: false,
    active: true,
    activationEpoch: SINGLE_SESSION_ACTIVATION_EPOCH,
  });
}

/** A data token for the store's current document content, or null before any document exists. */
export function captureStoreDataToken(state: StoreSessionView): DataToken | null {
  if (!hasSession(state)) return null;
  return captureDataToken({
    sessionId: state.documentId,
    revision: state.documentRevision,
    branchRevision: state.branchRevision,
  });
}

/** A presentation token for the store's current document, or null before any document exists. */
export function captureStorePresentationToken(state: StoreSessionView): PresentationToken | null {
  if (!hasSession(state)) return null;
  return capturePresentationToken({
    sessionId: state.documentId,
    revision: state.documentRevision,
    branchRevision: state.branchRevision,
    activationEpoch: SINGLE_SESSION_ACTIVATION_EPOCH,
  });
}
