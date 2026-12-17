/**
 * PEWORK-578: the binding between the workspace store (which sessions exist, which is active) and the StoreContext (which
 * document is live). Session data is the photo's `DocumentSlice`.
 *
 * ONE ownership rule: the registry says WHICH photo is active; the store says what is LIVE; they are only ever changed together,
 * and a disagreement is a refusal, never a repair. Concretely:
 *  - `addPhoto` makes a new photo live (REPLACE_DOCUMENT, retaining the outgoing one) and registers it as the active session in one
 *    registry step, after saving the outgoing photo's latest slice into its own session;
 *  - a switch saves the outgoing photo's latest slice, then dispatches SWITCH_DOCUMENT with the target's saved slice, and proves
 *    the store accepted it (the live id is the target's) before the switch counts. A store that refused throws, so the switcher
 *    rolls the registry back and A stays active;
 *  - `close` ends only a PARKED session and releases its assets (RELEASE_PARKED_DOCUMENT). Closing the active photo is refused
 *    here: that is the close slice (PEWORK-579), which has to prepare a neighbour first.
 *
 * Gestures, IME and drafts must be settled by the caller before any of these run; this module does not defer them.
 * Nothing constructs a binding in production yet: no feature flag exists and no UI calls it, so default behavior is unchanged.
 */
import { captureDocumentSlice, isDocumentSlice, type DocumentSlice } from './document-slice.ts';
import type { Action, StoreData } from './StoreContext.tsx';
import { createWorkspaceStore } from '../engine/workspace/workspace-store.ts';

export type StoreWorkspaceHost = Readonly<{
  getCurrentState: () => StoreData;
  dispatch: (action: Action) => void;
}>;

export type AddPhotoRequest = Readonly<{
  label: string;
  payload: Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
}>;

export type AddPhotoOutcome =
  | Readonly<{ ok: true; sessionId: string }>
  | Readonly<{ ok: false; reason: 'no-active-photo' | 'live-mismatch' | 'duplicate-document' | 'store-refused' }>;

export function createStoreWorkspace(host: StoreWorkspaceHost) {
  const workspace = createWorkspaceStore<DocumentSlice, DocumentSlice>({
    prepare: async (target) => target.data,
    publish: (incoming, target, outgoing) => {
      const live = host.getCurrentState();
      if (live.documentId !== outgoing.data.documentId) throw new Error('the live photo is not the active session');
      // Save the slice the outgoing photo leaves with BEFORE the store switches, so nothing that can throw runs after it has.
      workspace.update(outgoing.id, { data: captureDocumentSlice(live) });
      host.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
      if (host.getCurrentState().documentId !== target.data.documentId) throw new Error('the store refused the switch');
    },
  });

  return {
    workspace,
    /** Registers the photo that is live right now as the active session. */
    adoptLive(label: string): string | null {
      if (!isDocumentSlice(captureDocumentSlice(host.getCurrentState()))) return null;
      return workspace.openActive({ label, data: captureDocumentSlice(host.getCurrentState()) });
    },
    /** Makes a new photo live, parking the active one, and registers it as the active session. */
    addPhoto(request: AddPhotoRequest): AddPhotoOutcome {
      const snapshot = workspace.getSnapshot();
      const active = snapshot.sessions.find((session) => session.id === snapshot.activeId);
      if (!active) return { ok: false, reason: 'no-active-photo' };
      const before = host.getCurrentState();
      if (before.documentId !== active.data.documentId) return { ok: false, reason: 'live-mismatch' };
      // A payload that names the live photo, or any registered one, would be a same-id RESET or a collision: refuse it before the
      // store is touched, so a failed add can never overwrite accepted A.
      const taken = new Set([before.documentId, ...snapshot.sessions.map((session) => session.data.documentId)]);
      if (taken.has(request.payload.documentId)) return { ok: false, reason: 'duplicate-document' };
      const outgoing = captureDocumentSlice(before);
      host.dispatch({ type: 'REPLACE_DOCUMENT', payload: { ...request.payload, retainOutgoing: true } });
      const now = host.getCurrentState();
      if (now.documentId !== request.payload.documentId || now.documentId === before.documentId) {
        return { ok: false, reason: 'store-refused' };
      }
      const data = captureDocumentSlice(now);
      return {
        ok: true,
        sessionId: workspace.openActive({ label: request.label, data }, { id: active.id, data: outgoing }),
      };
    },
    /** Saves the live photo's latest slice into its session. Call after each accepted commit. */
    syncActive(): boolean {
      const snapshot = workspace.getSnapshot();
      const active = snapshot.sessions.find((session) => session.id === snapshot.activeId);
      const live = host.getCurrentState();
      // A disagreement is refused, never repaired: a live photo the registry did not open is not written into any session.
      if (!active || live.documentId !== active.data.documentId) return false;
      return workspace.update(active.id, { data: captureDocumentSlice(live) });
    },
    /** Closes a PARKED photo and releases its assets. The active photo and unknown ids are refused. */
    close(sessionId: string): boolean {
      const snapshot = workspace.getSnapshot();
      const record = snapshot.sessions.find((session) => session.id === sessionId);
      if (!record || snapshot.activeId === sessionId) return false;
      if (!workspace.close(sessionId)) return false;
      host.dispatch({ type: 'RELEASE_PARKED_DOCUMENT', payload: { documentId: record.data.documentId } });
      return true;
    },
  };
}
