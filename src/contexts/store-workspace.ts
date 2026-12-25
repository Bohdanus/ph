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
 * The active session holds no document content (PEWORK-1414): its slot is a `LivePhotoSlot`, and the live store is the only
 * owner of the live photo's layers, history and presentations. A full `DocumentSlice` exists only for a PARKED photo; it is
 * captured from the live store as the photo departs and dropped from the registry as it returns. A copy kept for the active
 * photo would keep records alive that an edit, a pruned redo branch or a cache promotion has already replaced.
 *
 * Gestures, IME and drafts must be settled by the caller before any of these run; this module does not defer them.
 * PEWORK-628 production integration: WorkspaceProvider constructs one binding for the StoreProvider lifetime, and the
 * WorkspaceCarousel routes session switching and explicit close requests through it. File > Add Photo uses a separate
 * static-PNG admission route and this binding's addPhoto operation; File > Open/New retain their existing one-photo
 * replacement behavior. The Add Photo route remains unavailable unless its reviewed decoder profile and shared memory
 * ledger are active.
 */
import { captureDocumentSlice, isDocumentSlice, type DocumentSlice } from './document-slice.ts';
import { overtakeDocumentImports } from '../hooks/useApp.ts';
import type { Action, StoreData } from './StoreContext.tsx';
import { checkDataToken } from '../engine/workspace/session-identity.ts';
import {
  closeSession,
  dataTokenFor,
  getSession,
  observeSession,
  type SessionRecord,
} from '../engine/workspace/session-registry.ts';
import {
  captureStoreDataToken,
  captureStorePresentationToken,
  checkStoreDataToken,
  checkStorePresentationToken,
  observeStoreSession,
  type StorePresentationToken,
} from '../engine/workspace/store-session.ts';
import type { SessionObservation, StaleReason, SynchronousResult } from '../engine/workspace/session-identity.ts';
import { createWorkspaceStore } from '../engine/workspace/workspace-store.ts';

/**
 * What the registry holds for the photo that is live now: its document id, and its two dirtiness flags as they were when it became
 * live. The flags are for a reader whose live view is one render behind (the unload guard); the live store has the current ones.
 */
export type LivePhotoSlot = Readonly<{
  live: true;
  documentId: string;
  hasImage: boolean;
  hasUnsavedChanges: boolean;
}>;

/** The state of one session: the whole slice while it is parked, a reference to the live store while it is active. */
export type PhotoSlot = DocumentSlice | LivePhotoSlot;

export function livePhotoSlot(state: Pick<StoreData, 'documentId' | 'hasImage' | 'hasUnsavedChanges'>): LivePhotoSlot {
  return Object.freeze({
    live: true,
    documentId: state.documentId,
    hasImage: state.hasImage,
    hasUnsavedChanges: state.hasUnsavedChanges,
  });
}

export type StoreWorkspaceHost = Readonly<{
  getCurrentState: () => StoreData;
  dispatch: (action: Action) => void;
  /** Receives errors thrown by workspace listeners (see `createWorkspaceStore`). */
  onListenerError?: (error: unknown) => void;
  /**
   * Prepares the photo a switch is going to (decoding, say) and resolves with the slice to make live. Default: the saved slice
   * as it is. The live photo may still be edited while this runs.
   */
  prepare?: (target: SessionRecord<DocumentSlice>, signal: AbortSignal) => Promise<DocumentSlice>;
  /** Read live gesture and draft state. False refuses a document transition. */
  canTransition?: () => boolean;
  /** True while a History navigation of the live photo is not accepted yet: its cursor and layers may still be rolled back. */
  hasPendingHistory?: () => boolean;
}>;

/** `history-pending`: a History navigation of the live photo is not accepted yet, so its content is not final. */
export type LivePresentationRefusal = Readonly<{ ok: false; reason: StaleReason | 'history-pending' }>;

export type AddPhotoRequest = Readonly<{
  label: string;
  payload: Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
}>;

export type AddPhotoOutcome =
  | Readonly<{ ok: true; sessionId: string }>
  | Readonly<{
      ok: false;
      reason: 'busy' | 'no-active-photo' | 'live-mismatch' | 'duplicate-document' | 'store-refused';
    }>;

/** The user's answer for ONE photo (the app's Save/Discard/Cancel meaning is the caller's). Anything but 'discard' keeps it. */
export type CloseDecision = 'discard' | 'cancel';

export type ClosePhotoOutcome =
  | Readonly<{ ok: true; closedId: string; activeId: string | null }>
  | Readonly<{
      ok: false;
      reason:
        | 'missing-target'
        | 'closed'
        | 'cancelled'
        /** The neighbor became active before cancellation; the requested photo remains open. */
        | 'cancelled-after-switch'
        | 'busy'
        /** The neighbor became active, but new work prevents closing the requested photo. */
        | 'busy-after-switch'
        | 'stale-target'
        /**
         * The photo was edited while its neighbour was preparing. The workspace has moved: the
         * neighbour is now active and live, and the photo is still open, parked, with the edit. Nothing was discarded.
         */
        | 'edited-while-switching'
        | 'live-mismatch'
        | 'neighbor-failed'
        | 'superseded'
        | 'store-refused';
    }>;

export function createStoreWorkspace(host: StoreWorkspaceHost) {
  let operationEpoch = 0;
  const canTransition = () => host.canTransition?.() ?? true;
  const workspace = createWorkspaceStore<PhotoSlot, DocumentSlice>({
    onListenerError: host.onListenerError,
    prepare: async (target, signal) => {
      if (!canTransition()) throw new Error('document transition is busy');
      const { data } = target;
      if (!isDocumentSlice(data)) throw new Error('the target photo has no parked state');
      return host.prepare ? host.prepare({ ...target, data }, signal) : data;
    },
    publish: (incoming, target, outgoing) => {
      if (!canTransition()) throw new Error('document transition is busy');
      const live = host.getCurrentState();
      if (live.documentId !== outgoing.data.documentId) throw new Error('the live photo is not the active session');
      // Save the slice the outgoing photo leaves with BEFORE the store switches, so nothing that can throw runs after it has.
      workspace.update(outgoing.id, { data: captureDocumentSlice(live) });
      // The incoming slice is about to be live, so its registry copy goes. A refused switch restores it with the transaction.
      workspace.update(target.id, { data: livePhotoSlot(incoming) });
      try {
        host.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
      } finally {
        // Whatever is still decoding was asked for on the photo just left; published now it would replace this one.
        if (host.getCurrentState().documentId === target.data.documentId) overtakeDocumentImports();
      }
      if (host.getCurrentState().documentId !== target.data.documentId) throw new Error('the store refused the switch');
    },
  });

  // The registry can roll back its own session removal if dispatch throws.
  // Already closed resources are not rolled back; the store refuses switches
  // to a releasing document and permits another release attempt.
  function closeParked(sessionId: string, documentId: string): boolean {
    let closed = false;
    workspace.commit(() => {
      closed = workspace.close(sessionId);
      if (closed) host.dispatch({ type: 'RELEASE_PARKED_DOCUMENT', payload: { documentId } });
    });
    return closed;
  }

  async function closePhoto(
    sessionId: unknown,
    decide: (record: SessionRecord<PhotoSlot>) => Promise<CloseDecision>
  ): Promise<ClosePhotoOutcome> {
    const requestEpoch = operationEpoch;
    if (!canTransition()) return { ok: false, reason: 'busy' };
    const start = workspace.getSnapshot();
    const record = getSession(start, sessionId);
    if (!record) {
      const probe = closeSession(start, sessionId);
      return { ok: false, reason: !probe.ok && probe.reason === 'closed' ? 'closed' : 'missing-target' };
    }
    const wasActive = start.activeId === record.id;
    // What the user is about to decide about: the registry's lifetime for a parked photo, the live document for the active one.
    const live = host.getCurrentState();
    if (wasActive && live.documentId !== record.data.documentId) return { ok: false, reason: 'live-mismatch' };
    // The active photo's content token includes its history cursor, so an Undo or Redo while the user decides is a change.
    const liveToken = wasActive ? captureStoreDataToken(live) : null;
    const parkedToken = wasActive ? null : dataTokenFor(start, record.id);
    // The active slot's flags date from when the photo became live: ask about the live ones.
    const answer = await decide(wasActive ? { ...record, data: livePhotoSlot(live) } : record);
    if (requestEpoch !== operationEpoch) return { ok: false, reason: 'cancelled' };
    if (!canTransition()) return { ok: false, reason: 'busy' };
    if (answer !== 'discard') return { ok: false, reason: 'cancelled' };

    const now = workspace.getSnapshot();
    if (!getSession(now, record.id)) return { ok: false, reason: 'closed' };
    const stillSame = wasActive
      ? liveToken !== null && now.activeId === record.id && checkStoreDataToken(liveToken, host.getCurrentState()).ok
      : parkedToken !== null &&
        now.activeId !== record.id &&
        checkDataToken(parkedToken, observeSession(now, record.id)).ok;
    if (!stillSame) return { ok: false, reason: 'stale-target' };

    if (!wasActive) {
      if (!closeParked(record.id, record.data.documentId)) return { ok: false, reason: 'closed' };
      return { ok: true, closedId: record.id, activeId: now.activeId };
    }

    const order = now.sessions.map((session) => session.id);
    const index = order.indexOf(record.id);
    const neighbor = order[index + 1] ?? order[index - 1] ?? null;
    if (neighbor === null) {
      try {
        host.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
      } catch (error) {
        // A partial disposal may have committed the close before surfacing its error.
        if (host.getCurrentState().documentId !== record.data.documentId) workspace.close(record.id);
        throw error;
      }
      if (host.getCurrentState().documentId === record.data.documentId) return { ok: false, reason: 'store-refused' };
      workspace.close(record.id);
      return { ok: true, closedId: record.id, activeId: null };
    }
    const switched = await workspace.switchTo(neighbor);
    // A listener can cancel as the switch commits. In that case the neighbor is already live, but the requested
    // photo must remain parked and open; cancellation cannot undo the completed switch.
    if (requestEpoch !== operationEpoch)
      return { ok: false, reason: switched.ok ? 'cancelled-after-switch' : 'cancelled' };
    if (!switched.ok) return { ok: false, reason: switched.reason === 'superseded' ? 'superseded' : 'neighbor-failed' };
    if (!canTransition()) return { ok: false, reason: 'busy-after-switch' };
    const after = workspace.getSnapshot();
    // The user may have moved again while the neighbour was preparing; only close this photo if it is still a parked one.
    if (after.activeId === record.id || !getSession(after, record.id)) return { ok: false, reason: 'superseded' };
    // The switch saved the slice this photo left with. An edit made while the neighbour was preparing is in that slice, not in
    // what the user decided about: keep the photo, now parked, with the edit, rather than discard it.
    const parked = getSession(after, record.id)!;
    if (!isDocumentSlice(parked.data) || !checkStoreDataToken(liveToken, parked.data).ok)
      return { ok: false, reason: 'edited-while-switching' };
    if (!closeParked(record.id, record.data.documentId)) return { ok: false, reason: 'closed' };
    return { ok: true, closedId: record.id, activeId: workspace.getSnapshot().activeId };
  }

  /**
   * The live photo as a session observation at the REGISTRY's activation epoch. `active` holds only while the registry's active
   * session is the live document, so a presentation token taken before A to B to A (same id, revisions and cursor after
   * SWITCH_DOCUMENT) is refused as `activation-changed`.
   */
  function observeLive(): SessionObservation | null {
    const snapshot = workspace.getSnapshot();
    const live = host.getCurrentState();
    const observation = observeStoreSession(live, snapshot.activationEpoch);
    if (!observation) return null;
    const active = snapshot.sessions.find((session) => session.id === snapshot.activeId);
    return Object.freeze({ ...observation, active: active?.data.documentId === live.documentId });
  }

  function checkLivePresentationToken(
    token: StorePresentationToken | null
  ): Readonly<{ ok: true }> | LivePresentationRefusal {
    const check = checkStorePresentationToken(token, host.getCurrentState(), observeLive());
    if (check.ok && host.hasPendingHistory?.()) return { ok: false, reason: 'history-pending' };
    return check;
  }

  return {
    workspace,
    /** Invalidate pending close decisions and abort in-flight switches during owner cleanup. */
    cancelPendingOperations(): void {
      operationEpoch++;
      workspace.cancelPendingSwitch();
    },
    observeLive,
    /**
     * A presentation token for the live photo's accepted content at the registry's current activation epoch. Null while there is
     * none: no photo, or a History navigation that is not accepted yet.
     */
    captureLivePresentationToken(): StorePresentationToken | null {
      if (host.hasPendingHistory?.()) return null;
      return captureStorePresentationToken(host.getCurrentState(), workspace.getSnapshot().activationEpoch);
    },
    checkLivePresentationToken,
    /** Runs the synchronous canvas commit `publish` only if the live photo still shows what `token` was captured for. */
    publishLivePresentation<T>(
      token: StorePresentationToken | null,
      publish: () => T & SynchronousResult<T>
    ): Readonly<{ ok: true; value: T }> | LivePresentationRefusal {
      const check = checkLivePresentationToken(token);
      if (!check.ok) return check;
      return { ok: true, value: publish() };
    },
    /**
     * Closes ONLY the requested photo (PEWORK-579). The photo's lifetime is captured at the request; `decide` is asked about THAT
     * photo; after the wait the target is judged against a fresh reading, so a photo edited, closed or replaced while the user was
     * deciding is `stale-target`/`closed`, never closed on the strength of an answer about other content.
     *  - parked photo: its session ends and its assets are released; the active photo is untouched;
     *  - active photo with a neighbour: the neighbour is made active first through the switcher (a failed preparation keeps this
     *    photo open and active), then this photo, now parked, is released;
     *  - the last photo: the live document is closed and the workspace is empty.
     * Closing never writes another session's slice.
     */
    closePhoto,
    /** Registers the photo that is live right now as the active session. */
    adoptLive(label: string): string | null {
      const live = host.getCurrentState();
      if (!isDocumentSlice(captureDocumentSlice(live))) return null;
      return workspace.openActive({ label, data: livePhotoSlot(live) });
    },
    /** Makes a new photo live, parking the active one, and registers it as the active session. */
    addPhoto(request: AddPhotoRequest): AddPhotoOutcome {
      if (!canTransition()) return { ok: false, reason: 'busy' };
      // Not part of canTransition: closing an unrelated parked photo does not move the live one, so it stays allowed.
      if (host.hasPendingHistory?.()) return { ok: false, reason: 'busy' };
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
      // REPLACE_DOCUMENT spreads updates over the live state. Start document-owned fields empty before applying the new
      // photo's explicit payload, so omitted fields cannot leak from the outgoing photo. Shared workspace state stays intact.
      const updates = {
        hasImage: false,
        fileName: '',
        totalSize: { width: 0, height: 0 },
        documentFrame: { x: 0, y: 0, width: 0, height: 0 },
        layers: {},
        deletedLayers: {},
        activeLayerId: null,
        selections: [],
        activeSelectionId: null,
        selectionDraft: { status: 'idle' } as const,
        selectionCleared: null,
        ...request.payload.updates,
        hasUnsavedChanges: request.payload.updates.hasUnsavedChanges ?? false,
      };
      try {
        host.dispatch({ type: 'REPLACE_DOCUMENT', payload: { ...request.payload, updates, retainOutgoing: true } });
      } catch (error) {
        // A replacement may have committed before a disposal error surfaced.
        const now = host.getCurrentState();
        if (now.documentId === request.payload.documentId && now.documentId !== before.documentId) {
          workspace.openActive({ label: request.label, data: livePhotoSlot(now) }, { id: active.id, data: outgoing });
        }
        throw error;
      }
      const now = host.getCurrentState();
      if (now.documentId !== request.payload.documentId || now.documentId === before.documentId) {
        return { ok: false, reason: 'store-refused' };
      }
      const data = livePhotoSlot(now);
      return {
        ok: true,
        sessionId: workspace.openActive({ label: request.label, data }, { id: active.id, data: outgoing }),
      };
    },
    /** Closes a PARKED photo and releases its assets. The active photo and unknown ids are refused. */
    close(sessionId: string): boolean {
      const snapshot = workspace.getSnapshot();
      const record = snapshot.sessions.find((session) => session.id === sessionId);
      if (!record || snapshot.activeId === sessionId) return false;
      return closeParked(sessionId, record.data.documentId);
    },
  };
}
