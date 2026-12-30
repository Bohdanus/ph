/**
 * PEWORK-578: the binding between the workspace store (which sessions exist, which is active) and the StoreContext (which
 * document is live). Session data is the photo's `DocumentSlice`.
 *
 * ONE ownership rule: the registry says WHICH photo is active; the store says what is LIVE; they are only ever changed together,
 * and a disagreement is a refusal, never a repair. For Add Photo and for a switch, leaving the shell included, the point of no
 * return is the store naming the new photo as live (PEWORK-1500): a fault after that is reported and the registry keeps the
 * photo; a fault before it changes nothing. Parking for the shell has the same point, the store showing the shell
 * (PEWORK-1535). Closing the only photo has its point where the store stops naming it. Concretely:
 *  - `addPhoto` makes a new photo live (REPLACE_DOCUMENT, retaining the outgoing one) and registers it as the active session in one
 *    registry step, after saving the outgoing photo's latest slice into its own session;
 *  - a switch saves the outgoing photo's latest slice, then dispatches SWITCH_DOCUMENT with the target's saved slice, and proves
 *    the store accepted it (the live id is the target's) before the switch counts. A store that refused throws, so the switcher
 *    rolls the registry back and A stays active. With a memory ledger it first asks for what showing the target takes
 *    (PEWORK-1449), and a refusal stages and dispatches nothing. While an earlier photo's memory waits for its paint, a
 *    refused switch waits for that paint and asks again, unless a newer choice has been made;
 *  - `close` ends only a PARKED session and releases its assets (RELEASE_PARKED_DOCUMENT). The active photo is closed by
 *    `closePhoto` (PEWORK-579), which prepares a neighbour first, or, when there is no memory for that and the user asks for it,
 *    by `closeActiveWithoutNeighbor` (PEWORK-581), which leaves the workspace shell: photos open, none active, nothing live.
 *    `activateFromShell` is the only way back from there.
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
import { overtakeDocumentImports } from '../hooks/document-import-revision.ts';
import type { Action, StoreData } from './StoreContext.tsx';
import type { EditorAuthority, EditorOwner } from './editor-authority.ts';
import { admitNeighborActivation, admitShellActivation, type ActivationAdmission } from './activation-admission.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { issueParkedReleaseReceipt } from './parked-release-receipt.ts';
import { leftSurfacesUnfreed, whenFailedDocumentSurfacesSettled } from '../util/document-surfaces.ts';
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
  UNINITIALIZED_DOCUMENT_ID,
  type StorePresentationToken,
} from '../engine/workspace/store-session.ts';
import type { SessionObservation, StaleReason, SynchronousResult } from '../engine/workspace/session-identity.ts';
import type { SwitchOutcome, SwitchRefusal } from '../engine/workspace/session-switch.ts';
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

/** Public photo metadata. A parked document slice and its backing are never part of a close decision. */
export type ObservedPhotoSlot = Readonly<{
  documentId: string;
  hasImage: boolean;
  hasUnsavedChanges: boolean;
}>;

function observePhotoRecord(record: SessionRecord<PhotoSlot>): SessionRecord<ObservedPhotoSlot> {
  const { documentId, hasImage, hasUnsavedChanges } = record.data;
  return Object.freeze({
    id: record.id,
    label: record.label,
    revision: record.revision,
    branchRevision: record.branchRevision,
    data: Object.freeze({ documentId, hasImage, hasUnsavedChanges }),
  });
}

export function livePhotoSlot(state: Pick<StoreData, 'documentId' | 'hasImage' | 'hasUnsavedChanges'>): LivePhotoSlot {
  return Object.freeze({
    live: true,
    documentId: state.documentId,
    hasImage: state.hasImage,
    hasUnsavedChanges: state.hasUnsavedChanges,
  });
}

/**
 * A stage for the display to take. `cancel` is not expected to throw: one that does reaches whoever asked for the cancel,
 * and the memory stays held, since nothing confirms that the canvases were freed.
 */
type StagedSurfaces = Readonly<{ cancel: () => void; whenSettled?: (run: () => void) => void }>;

/** Runs `release` once the staged canvases are gone or on screen. Never, if that cannot be confirmed. */
function whenStageSettled(staged: StagedSurfaces | undefined, release: () => void): void {
  if (staged?.whenSettled) staged.whenSettled(release);
  else release();
}

export type StoreWorkspaceHost = Readonly<{
  getCurrentState: () => StoreData;
  /** Mounted Store lifetime's private issuer. Isolated model hosts do not own a Store. */
  authority?: EditorAuthority;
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
  /**
   * Allocates the display canvases of a photo about to become live, without touching the ones on screen. May throw; an error
   * `leftSurfacesUnfreed` knows left canvases behind. `cancel` frees them; once the photo is live they belong to the display.
   * `whenSettled` runs only once every canvas no longer shown is known to be freed. Without it, that is at once.
   */
  stageSurfaces?: (photo: DocumentSlice) => StagedSurfaces;
  /**
   * Reads what the live photo has on screen beyond its document (the view, the measurements) and returns the function that puts it
   * back. It is kept while the photo is parked and dropped when the photo closes; it is never saved.
   */
  capturePhotoView?: () => () => void;
  /** Clears the same things, for a photo that has none of its own yet. */
  resetPhotoView?: () => void;
  /** Resolves when the photo is on screen, or can no longer get there. Default: at once. */
  afterPaint?: (documentId: string) => Promise<void>;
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
      reason:
        'busy' | 'no-active-photo' | 'live-mismatch' | 'duplicate-document' | 'invalid-document' | 'store-refused';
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
        /** There is no memory to show the neighbour. Nothing changed: the photo is still active. */
        | 'neighbor-denied'
        | 'superseded'
        | 'store-refused';
    }>;

export type WorkspaceSwitchOutcome = SwitchOutcome | Readonly<{ ok: false; reason: 'memory-denied' | 'busy' }>;

export type PressureCloseOutcome =
  | Readonly<{ ok: true; closedId: string }>
  | Readonly<{
      ok: false;
      reason:
        | 'missing-target'
        | 'closed'
        | 'busy'
        | 'history-pending'
        | 'not-active'
        | 'live-mismatch'
        /** It is the only open photo: `closePhoto` ends it without needing a neighbour. */
        | 'no-survivor'
        /** Nobody accounts for memory, so nobody could admit the way back: `closePhoto` closes it as usual. */
        | 'no-ledger'
        | 'store-refused';
    }>
  /** The photo left the screen but could not be released. It stays open, parked, and can only be closed again. */
  | Readonly<{ ok: false; reason: 'release-failed'; error: unknown }>;

export type ShellActivationOutcome =
  | Readonly<{ ok: true }>
  | Readonly<{
      ok: false;
      reason:
        | 'busy'
        /** A photo is active, or there is none to activate. */
        | 'not-shell'
        /** An earlier release of this photo failed part way: it can only be closed again. */
        | 'release-failed'
        | 'memory-denied'
        /** Nobody accounts for memory, so nobody can admit it. */
        | 'no-ledger'
        | SwitchRefusal;
      error?: unknown;
    }>;

export function createStoreWorkspace(host: StoreWorkspaceHost) {
  let operationEpoch = 0;
  /** The session `activateFromShell` is bringing back. Only that one was admitted, so only that one may be published. */
  let activating: string | null = null;
  /** Returns the memory granted to the switch that has not published yet. */
  let releasePreparing: (() => void) | null = null;
  /** The stage of the photo that last came back from the shell. */
  let arrivedStage: StagedSurfaces | undefined;
  /** Settles when the latest published photo has returned its memory. Null once it has. */
  let painting: Promise<void> | null = null;
  /** Counts requests to move between photos, so that a switch waiting for a paint can tell it was overtaken. */
  let choices = 0;
  /** Documents whose release failed. The store keeps them parked and refuses to make them live again. */
  const failedReleases = new Set<string>();
  /** Puts back what each parked photo had on screen, by document id. */
  const parkedViews = new Map<string, () => void>();
  /** For a fault after the store took a change. Throwing it would undo or misreport what has already happened. */
  function reportAccepted(error: unknown): void {
    try {
      console.error('The photo changed, but a later step failed', error);
    } catch {
      // A diagnostic sink cannot roll back an already accepted photo.
    }
  }
  /** Shows or clears what a photo has on screen. The photos have moved by now, so a fault here is only reported. */
  function attemptView(step: (() => void) | undefined): void {
    try {
      step?.();
    } catch (error) {
      reportAccepted(error);
    }
  }
  /** Another photo has become live: shows what it had on screen, or a clean start. `departed` is the photo it replaced. */
  function exchangeView(arrivedId: string, departed?: Readonly<{ documentId: string; view?: () => void }>): void {
    if (departed?.view) parkedViews.set(departed.documentId, departed.view);
    const restore = parkedViews.get(arrivedId) ?? host.resetPhotoView;
    parkedViews.delete(arrivedId);
    attemptView(restore);
  }
  /**
   * No photo is live any more. A stage the display never took would otherwise stay pending for good, holding its memory:
   * the display takes it only when the live document changes. `cancel` does nothing once it has.
   */
  function dropUnshownStage(): void {
    attemptView(arrivedStage?.cancel);
    arrivedStage = undefined;
  }
  const canTransition = (owner?: EditorOwner) =>
    (owner ? owner.current() : (host.authority?.idle() ?? true)) && (host.canTransition?.() ?? true);
  /** Makes a prepared photo live and proves that the store took it. Throws otherwise, inside the switch's transaction. */
  function publishLive(incoming: DocumentSlice, target: SessionRecord<PhotoSlot>, owner?: EditorOwner): void {
    // The incoming slice is about to be live, so its registry copy goes. A refused switch restores it with the transaction.
    registry.update(target.id, { data: livePhotoSlot(incoming) });
    const accepted = () => host.getCurrentState().documentId === target.data.documentId;
    try {
      const action: Action = Object.freeze({ type: 'SWITCH_DOCUMENT', payload: Object.freeze({ incoming }) });
      if (host.authority && (!owner || !owner.delegate(action, host.getCurrentState())))
        throw new Error('switch authority refused');
      host.dispatch(action);
    } catch (error) {
      if (!accepted()) throw error;
      reportAccepted(error);
    }
    if (!accepted()) throw new Error('the store refused the switch');
    // Whatever is still decoding was asked for before this photo was live; published now it would replace it.
    overtakeDocumentImports();
    // Published: its memory now waits for the paint, and no later request may return it.
    releasePreparing = null;
  }

  /** For a request that supersedes the one preparing, which therefore never publishes. */
  function returnPreparingMemory(): void {
    releasePreparing?.();
    releasePreparing = null;
  }

  type PreparedPhoto = Readonly<{
    incoming: DocumentSlice;
    owner?: EditorOwner;
    departing?: Readonly<{ live: StoreData; slice: DocumentSlice; view?: () => void }>;
  }>;
  const registry = createWorkspaceStore<PhotoSlot, PreparedPhoto, EditorOwner>({
    onListenerError: host.onListenerError,
    prepare: async (target, signal, owner) => {
      if ((host.authority && !owner) || !canTransition(owner)) throw new Error('document transition is busy');
      const { data } = target;
      if (!isDocumentSlice(data)) throw new Error('the target photo has no parked state');
      const incoming = host.prepare ? await host.prepare({ ...target, data }, signal) : data;
      return { incoming, owner };
    },
    preparePublication: (prepared, _target, outgoing) => {
      if (!canTransition(prepared.owner)) throw new Error('document transition is busy');
      const live = host.getCurrentState();
      if (live.documentId !== outgoing.data.documentId) throw new Error('the live photo is not the active session');
      const slice = captureDocumentSlice(live);
      const view = host.capturePhotoView?.();
      if (!canTransition(prepared.owner) || host.getCurrentState() !== live) {
        throw new Error('the outgoing photo changed while preparing publication');
      }
      return { ...prepared, departing: { live, slice, view } };
    },
    publish: ({ incoming, departing, owner }, target, outgoing) => {
      if (!canTransition(owner) || !departing || host.getCurrentState() !== departing.live) {
        throw new Error('the outgoing photo changed before publication');
      }
      registry.update(outgoing.id, { data: departing.slice });
      publishLive(incoming, target, owner);
      exchangeView(incoming.documentId, { documentId: departing.live.documentId, view: departing.view });
    },
    publishFromEmpty: ({ incoming, owner }, target) => {
      if (activating !== target.id)
        throw new Error('a photo leaves the workspace shell only through activateFromShell');
      if (!canTransition(owner)) throw new Error('document transition is busy');
      publishLive(incoming, target, owner);
      exchangeView(incoming.documentId);
    },
  });

  type Granted = Extract<ActivationAdmission, { ok: true }>;

  /** Returns the memory of an activation that has published, once its canvases are on screen or can no longer get there. */
  function releaseAfterPaint(documentId: string, admission: Granted, staged?: StagedSurfaces): void {
    // Through a promise of its own, so that a throw is a rejection too.
    const painted = new Promise<void>((resolve) => {
      resolve(host.afterPaint?.(documentId));
    });
    const settle = () => {
      whenStageSettled(staged, admission.release);
      if (painting === returned) painting = null;
    };
    const returned: Promise<void> = painted.then(settle, settle);
    painting = returned;
  }

  /** The switch an admission was granted for. The memory is returned after the paint, or at once if nothing published. */
  async function switchAdmitted(
    sessionId: string,
    documentId: string,
    admission: Granted,
    owner?: EditorOwner
  ): Promise<SwitchOutcome> {
    returnPreparingMemory();
    releasePreparing = admission.release;
    let published = false;
    try {
      const switched = await registry.switchTo(sessionId, owner);
      published = switched.ok;
      return switched;
    } finally {
      if (published) releaseAfterPaint(documentId, admission);
      else admission.release();
    }
  }

  /** The ordinary switch: asks for the target's display memory before anything is staged, allocated or dispatched. */
  async function switchTo(target: unknown): Promise<WorkspaceSwitchOutcome> {
    if (host.authority && !host.authority.idle()) return Promise.resolve({ ok: false, reason: 'busy' });
    const choice = ++choices;
    const snapshot = registry.getSnapshot();
    const record = getSession(snapshot, target);
    // With nothing active it is refused as such, before it prepares anything: only activateFromShell leaves the shell.
    if (snapshot.activeId === null && record) return { ok: false, reason: 'no-active-session' };
    // Mounted editors acquire before preparation/admission. A refused independent choice may not overtake an admitted one.
    if (host.authority) {
      if (!record || record.id === snapshot.activeId || !isDocumentSlice(record.data)) return registry.switchTo(target);
      if (!canTransition() || host.hasPendingHistory?.()) return { ok: false, reason: 'busy' };
      const outgoing = host.getCurrentState();
      if (
        snapshot.sessions.find((session) => session.id === snapshot.activeId)?.data.documentId !== outgoing.documentId
      )
        return { ok: false, reason: 'stale-active' };
      const owner = host.authority.acquire({ kind: 'switch', outgoing, incoming: record.data });
      if (!owner) return { ok: false, reason: 'busy' };
      try {
        if (!getWorkspaceLedger()) return await registry.switchTo(record.id, owner);
        const admission = admitNeighborActivation(outgoing, record.data);
        if (!admission.ok) return { ok: false, reason: 'memory-denied' };
        return await switchAdmitted(record.id, record.data.documentId, admission, owner);
      } finally {
        owner.release();
      }
    }
    // Every request supersedes the one preparing, so that one's memory is free for this one.
    returnPreparingMemory();
    // Only a switch to a parked photo asks. The registry refuses the others, and a busy editor, as it always has.
    if (!getWorkspaceLedger() || !canTransition() || !record || !isDocumentSlice(record.data))
      return registry.switchTo(target);
    const admission = admitNeighborActivation(host.getCurrentState(), record.data);
    if (admission.ok) return switchAdmitted(record.id, record.data.documentId, admission);
    // The refused choice is still the newest one: the one before it must not publish.
    registry.cancelPendingSwitch();
    if (!painting) return Promise.resolve({ ok: false, reason: 'memory-denied' });
    const operation = operationEpoch;
    return painting.then(() =>
      choice === choices &&
      operation === operationEpoch &&
      registry.getSnapshot().activationEpoch === snapshot.activationEpoch
        ? switchTo(target)
        : { ok: false, reason: 'superseded' }
    );
  }

  const workspace: Omit<typeof registry, 'switchTo'> & Readonly<{ switchTo: typeof switchTo }> = {
    ...registry,
    switchTo,
  };

  // The registry can roll back its own session removal if dispatch throws.
  // Already closed resources are not rolled back; the store refuses switches
  // to a releasing document and permits another release attempt.
  function closeParked(
    sessionId: string,
    documentId: string,
    owner?: EditorOwner
  ): Readonly<{ ok: true }> | Readonly<{ ok: false; reason: 'busy' | 'closed' | 'store-refused' }> {
    if (host.authority && !owner?.current()) return { ok: false, reason: 'busy' };
    const refused = new Error('the store refused the parked release');
    try {
      let closed = false;
      workspace.commit(() => {
        closed = workspace.close(sessionId);
        if (!closed) return;
        const action: Action = Object.freeze({
          type: 'RELEASE_PARKED_DOCUMENT',
          payload: Object.freeze({ documentId, receipt: issueParkedReleaseReceipt(documentId) }),
        });
        if (host.authority && (!owner || !owner.delegate(action, host.getCurrentState()))) throw refused;
        try {
          host.dispatch(action);
        } catch (error) {
          if (!owner?.completed(action)) {
            failedReleases.add(documentId);
            throw error;
          }
          reportAccepted(error);
        }
        // Spending a grant is not retirement. A swallowed dispatch is not successful logical removal.
        if (host.authority && !owner?.completed(action)) throw refused;
        failedReleases.delete(documentId);
        parkedViews.delete(documentId);
      });
      return closed ? { ok: true } : { ok: false, reason: 'closed' };
    } catch (error) {
      if (error === refused) return { ok: false, reason: 'store-refused' };
      throw error;
    }
  }

  function missingReason(sessionId: unknown): 'closed' | 'missing-target' {
    const probe = closeSession(workspace.getSnapshot(), sessionId);
    return !probe.ok && probe.reason === 'closed' ? 'closed' : 'missing-target';
  }

  function closeActiveWithoutNeighbor(sessionId: string): PressureCloseOutcome {
    if (!canTransition()) return { ok: false, reason: 'busy' };
    if (host.hasPendingHistory?.()) return { ok: false, reason: 'history-pending' };
    const snapshot = workspace.getSnapshot();
    const record = getSession(snapshot, sessionId);
    if (!record) return { ok: false, reason: missingReason(sessionId) };
    if (snapshot.activeId !== record.id) return { ok: false, reason: 'not-active' };
    const { documentId } = record.data;
    const live = host.getCurrentState();
    if (live.documentId !== documentId) return { ok: false, reason: 'live-mismatch' };
    // A photo whose release failed cannot be opened again, so it leaves nothing to go back to.
    const survives = snapshot.sessions.some((s) => s.id !== record.id && !failedReleases.has(s.data.documentId));
    if (!survives) return { ok: false, reason: 'no-survivor' };
    if (!getWorkspaceLedger()) return { ok: false, reason: 'no-ledger' };

    const owner = host.authority?.acquire({ kind: 'close', outgoing: live, targetId: documentId, transition: 'park' });
    if (host.authority && !owner) return { ok: false, reason: 'busy' };
    try {
      const refused = new Error('the store refused to park the photo');
      try {
        workspace.commit(() => {
          workspace.parkActive(record.id, captureDocumentSlice(live));
          try {
            const action: Action = Object.freeze({ type: 'PARK_LIVE_DOCUMENT' });
            if (host.authority && (!owner || !owner.delegate(action, host.getCurrentState()))) throw refused;
            host.dispatch(action);
          } catch (error) {
            // The store showing the shell is the point of no return: undoing the park would name a photo that is not live.
            if (host.getCurrentState().documentId !== UNINITIALIZED_DOCUMENT_ID) throw error;
            reportAccepted(error);
          }
          if (host.getCurrentState().documentId !== UNINITIALIZED_DOCUMENT_ID) throw refused;
          overtakeDocumentImports();
          dropUnshownStage();
          attemptView(host.resetPhotoView);
        });
      } catch (error) {
        if (error !== refused) throw error;
        return { ok: false, reason: 'store-refused' };
      }
      // A step of its own: a release that fails must not undo the park, since the store cannot make this photo live again.
      try {
        const released = closeParked(record.id, documentId, owner ?? undefined);
        if (!released.ok) return released;
      } catch (error) {
        return { ok: false, reason: 'release-failed', error };
      }
      return { ok: true, closedId: record.id };
    } finally {
      owner?.release();
    }
  }

  async function activateFromShell(sessionId: string): Promise<ShellActivationOutcome> {
    if (activating !== null || !canTransition()) return { ok: false, reason: 'busy' };
    const snapshot = workspace.getSnapshot();
    if (
      snapshot.activeId !== null ||
      snapshot.sessions.length === 0 ||
      host.getCurrentState().documentId !== UNINITIALIZED_DOCUMENT_ID
    )
      return { ok: false, reason: 'not-shell' };
    const record = getSession(snapshot, sessionId);
    if (!record) return { ok: false, reason: missingReason(sessionId) };
    const { data } = record;
    if (failedReleases.has(data.documentId)) return { ok: false, reason: 'release-failed' };
    if (!isDocumentSlice(data)) return { ok: false, reason: 'prepare-failed' };

    if (!getWorkspaceLedger()) return { ok: false, reason: 'no-ledger' };
    const owner = host.authority?.acquire({ kind: 'switch', outgoing: host.getCurrentState(), incoming: data });
    if (host.authority && !owner) return { ok: false, reason: 'busy' };
    try {
      const admission = admitShellActivation(data);
      if (!admission.ok) return { ok: false, reason: 'memory-denied' };
      activating = record.id;
      let staged: StagedSurfaces | undefined;
      let published = false;
      let abandoned = false;
      // Stands for this attempt's memory until it publishes. A request that supersedes or cancels it, and the attempt's own
      // failure, free the staged canvases first: the memory follows them, not the request.
      const abandon = () => {
        if (abandoned) return;
        abandoned = true;
        // A cancel that throws confirms nothing, so the memory stays held.
        staged?.cancel();
        whenStageSettled(staged, admission.release);
      };
      try {
        try {
          staged = host.stageSurfaces?.(data);
        } catch (error) {
          abandoned = true;
          if (!whenFailedDocumentSurfacesSettled(error, admission.release) && !leftSurfacesUnfreed(error))
            admission.release();
          return { ok: false, reason: 'prepare-failed', error };
        }
        releasePreparing = abandon;
        // The registry's own switch: the public one is refused with nothing active, even while this one is running.
        const switched = await registry.switchTo(record.id, owner ?? undefined);
        published = switched.ok;
        return switched;
      } finally {
        activating = null;
        if (published) {
          arrivedStage = staged;
          releaseAfterPaint(data.documentId, admission, staged);
        } else {
          if (releasePreparing === abandon) releasePreparing = null;
          abandon();
        }
      }
    } finally {
      owner?.release();
    }
  }

  /** The photo `closePhoto` shows in place of this one: the next, else the one before, that can still be shown. */
  function closeNeighbor(sessionId: string): SessionRecord<PhotoSlot> | undefined {
    const { sessions } = workspace.getSnapshot();
    const index = sessions.findIndex((session) => session.id === sessionId);
    if (index < 0) return undefined;
    return [...sessions.slice(index + 1), ...sessions.slice(0, index).reverse()].find(
      (session) => !failedReleases.has(session.data.documentId)
    );
  }

  async function closePhoto(
    sessionId: unknown,
    decide: (record: SessionRecord<ObservedPhotoSlot>) => Promise<CloseDecision>
  ): Promise<ClosePhotoOutcome> {
    if (!canTransition()) return { ok: false, reason: 'busy' };
    const requestEpoch = operationEpoch;
    choices++;
    const start = workspace.getSnapshot();
    const record = getSession(start, sessionId);
    if (!record) return { ok: false, reason: missingReason(sessionId) };
    const wasActive = start.activeId === record.id;
    // What the user is about to decide about: the registry's lifetime for a parked photo, the live document for the active one.
    const live = host.getCurrentState();
    if (wasActive && live.documentId !== record.data.documentId) return { ok: false, reason: 'live-mismatch' };
    // The active photo's content token includes its history cursor, so an Undo or Redo while the user decides is a change.
    const liveToken = wasActive ? captureStoreDataToken(live) : null;
    const parkedToken = wasActive ? null : dataTokenFor(start, record.id);
    // The active slot's flags date from when the photo became live: ask about the live ones.
    const plannedNeighbor = wasActive && start.sessions.length > 1 ? closeNeighbor(record.id) : undefined;
    const plannedData = plannedNeighbor?.data;
    if (host.authority && wasActive && start.sessions.length > 1 && !isDocumentSlice(plannedData))
      return { ok: false, reason: 'neighbor-failed' };
    const transition = !wasActive
      ? ('parked' as const)
      : start.sessions.length === 1
        ? ('last' as const)
        : { incoming: plannedData as DocumentSlice };
    const owner = host.authority?.acquire({
      kind: 'close',
      outgoing: live,
      targetId: record.data.documentId,
      transition,
    });
    if (host.authority && !owner) return { ok: false, reason: 'busy' };
    try {
      const answer = await decide(observePhotoRecord(wasActive ? { ...record, data: livePhotoSlot(live) } : record));
      if (requestEpoch !== operationEpoch) return { ok: false, reason: 'cancelled' };
      if (!canTransition(owner ?? undefined)) return { ok: false, reason: 'busy' };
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
        const released = closeParked(record.id, record.data.documentId, owner ?? undefined);
        if (!released.ok) return released;
        return { ok: true, closedId: record.id, activeId: now.activeId };
      }

      if (now.sessions.length === 1) {
        try {
          const action: Action = Object.freeze({ type: 'CLOSE_LIVE_DOCUMENT' });
          if (host.authority && (!owner || !owner.delegate(action, host.getCurrentState())))
            return { ok: false, reason: 'store-refused' };
          host.dispatch(action);
        } catch (error) {
          // A partial disposal may commit the close before surfacing its error. From then on the close has happened.
          if (host.getCurrentState().documentId === record.data.documentId) throw error;
          reportAccepted(error);
        }
        if (host.getCurrentState().documentId === record.data.documentId) return { ok: false, reason: 'store-refused' };
        // An import still decoding was asked for on the photo that was just closed; it may not reopen the workspace.
        overtakeDocumentImports();
        dropUnshownStage();
        workspace.commit(() => {
          workspace.close(record.id);
          attemptView(host.resetPhotoView);
        });
        return { ok: true, closedId: record.id, activeId: null };
      }
      const neighbor = host.authority ? plannedNeighbor : closeNeighbor(record.id);
      // Asked last, about the photos as they are now. A denial ends here: only the user may choose to close without a neighbour.
      const neighborData = neighbor?.data;
      if (!neighbor || !isDocumentSlice(neighborData)) return { ok: false, reason: 'neighbor-failed' };
      // As a switch would: the one still preparing is overtaken, so its memory is free for this one.
      returnPreparingMemory();
      const admission = admitNeighborActivation(host.getCurrentState(), neighborData);
      if (!admission.ok) {
        // Its memory is gone, so it must not publish.
        registry.cancelPendingSwitch();
        return { ok: false, reason: 'neighbor-denied' };
      }
      const switched = await switchAdmitted(neighbor.id, neighborData.documentId, admission, owner ?? undefined);
      // A listener can cancel as the switch commits. In that case the neighbor is already live, but the requested
      // photo must remain parked and open; cancellation cannot undo the completed switch.
      if (requestEpoch !== operationEpoch)
        return { ok: false, reason: switched.ok ? 'cancelled-after-switch' : 'cancelled' };
      if (!switched.ok)
        return { ok: false, reason: switched.reason === 'superseded' ? 'superseded' : 'neighbor-failed' };
      if (!canTransition(owner ?? undefined)) return { ok: false, reason: 'busy-after-switch' };
      const after = workspace.getSnapshot();
      // The user may have moved again while the neighbour was preparing; only close this photo if it is still a parked one.
      if (after.activeId === record.id || !getSession(after, record.id)) return { ok: false, reason: 'superseded' };
      // The switch saved the slice this photo left with. An edit made while the neighbour was preparing is in that slice, not in
      // what the user decided about: keep the photo, now parked, with the edit, rather than discard it.
      const parked = getSession(after, record.id)!;
      if (!isDocumentSlice(parked.data) || !checkStoreDataToken(liveToken, parked.data).ok)
        return { ok: false, reason: 'edited-while-switching' };
      const released = closeParked(record.id, record.data.documentId, owner ?? undefined);
      if (!released.ok) return released;
      return { ok: true, closedId: record.id, activeId: workspace.getSnapshot().activeId };
    } finally {
      owner?.release();
    }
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
      returnPreparingMemory();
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
     *  - active photo with a neighbour: the neighbour is made active first through the switcher (a failed preparation, or no
     *    memory for it, keeps this photo open and active), then this photo, now parked, is released;
     *  - the last photo: the live document is closed and the workspace is empty.
     * Closing never writes another session's slice.
     */
    closePhoto,
    /**
     * Closes the ACTIVE photo without preparing a neighbour, so it allocates nothing (PEWORK-581). It discards the photo and must
     * only answer an explicit request for exactly that. The other photos stay parked as they are and none becomes active.
     */
    closeActiveWithoutNeighbor,
    closeNeighbor(sessionId: string): SessionRecord<ObservedPhotoSlot> | undefined {
      const neighbor = closeNeighbor(sessionId);
      return neighbor && observePhotoRecord(neighbor);
    },
    /** True for a photo whose release failed part way: it stays listed, cannot become live and can only be closed again. */
    releaseFailed(sessionId: string): boolean {
      const record = getSession(workspace.getSnapshot(), sessionId);
      return record !== undefined && record !== null && failedReleases.has(record.data.documentId);
    },
    /** Makes a parked photo live while none is active. The memory it needs is reserved first and returned once it is on screen. */
    activateFromShell,
    /** Registers the photo that is live right now as the active session. */
    adoptLive(label: string): string | null {
      const { activeId, sessions } = workspace.getSnapshot();
      // In the workspace shell a live document would be one that no session opened.
      if (activeId === null && sessions.length > 0) return null;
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
      const payload = request.payload;
      const documentId = payload.documentId;
      if (
        typeof documentId !== 'string' ||
        documentId.trim().length === 0 ||
        documentId === UNINITIALIZED_DOCUMENT_ID
      ) {
        return { ok: false, reason: 'invalid-document' };
      }
      const taken = new Set([before.documentId, ...snapshot.sessions.map((session) => session.data.documentId)]);
      if (taken.has(documentId)) return { ok: false, reason: 'duplicate-document' };
      const owner = host.authority?.acquire({ kind: 'add', outgoing: before, incomingId: documentId });
      if (host.authority && !owner) return { ok: false, reason: 'busy' };
      try {
        // Resolve fallible metadata before the first accepted write. Never call request accessors after acceptance.
        const label = request.label;
        if (typeof label !== 'string') return { ok: false, reason: 'invalid-document' };
        const outgoing = captureDocumentSlice(before);
        const departed = { documentId: before.documentId, view: host.capturePhotoView?.() };
        // View preparation may synchronously enter other code. Never publish from an overtaken accepted pair.
        if (
          !canTransition(owner ?? undefined) ||
          host.hasPendingHistory?.() ||
          host.getCurrentState() !== before ||
          workspace.getSnapshot() !== snapshot
        ) {
          return { ok: false, reason: 'busy' };
        }
        // REPLACE_DOCUMENT spreads updates over the live state. Start document-owned fields empty before applying the new
        // photo's explicit payload, so omitted fields cannot leak from the outgoing photo. Shared workspace state stays intact.
        const updates = {
          hasImage: false,
          fileName: '',
          totalSize: { width: 0, height: 0 },
          documentFrame: { x: 0, y: 0, width: 0, height: 0 },
          documentResolution: null,
          layers: {},
          deletedLayers: {},
          activeLayerId: null,
          selections: [],
          activeSelectionId: null,
          selectionDraft: { status: 'idle' } as const,
          selectionCleared: null,
          ...payload.updates,
          hasUnsavedChanges: payload.updates.hasUnsavedChanges ?? false,
        };
        // The Store has accepted the photo once it names the new document. Publish the matching registry
        // and its view before notifying registry listeners. No older view work runs after that notification.
        const registerAccepted = (now: StoreData): string => {
          let sessionId!: string;
          registry.commit(() => {
            sessionId = registry.openActive({ label, data: livePhotoSlot(now) }, { id: active.id, data: outgoing });
            exchangeView(now.documentId, departed);
          });
          return sessionId;
        };
        const replacement: Action = Object.freeze({
          type: 'REPLACE_DOCUMENT',
          payload: Object.freeze({ ...payload, documentId, updates: Object.freeze(updates), retainOutgoing: true }),
        });
        if (
          !canTransition(owner ?? undefined) ||
          host.getCurrentState() !== before ||
          workspace.getSnapshot() !== snapshot ||
          (owner && !owner.delegate(replacement, before))
        )
          return { ok: false, reason: 'busy' };
        try {
          host.dispatch(replacement);
        } catch (error) {
          // A replacement may have committed before a disposal error surfaced.
          const now = host.getCurrentState();
          if (now.documentId === documentId && now.documentId !== before.documentId) {
            registerAccepted(now);
          }
          throw error;
        }
        const now = host.getCurrentState();
        if (now.documentId !== documentId || now.documentId === before.documentId) {
          return { ok: false, reason: 'store-refused' };
        }
        return { ok: true, sessionId: registerAccepted(now) };
      } finally {
        owner?.release();
      }
    },
    /** Closes a PARKED photo and releases its assets. The active photo and unknown ids are refused. */
    close(sessionId: string): boolean {
      if (host.authority && !host.authority.idle()) return false;
      const snapshot = workspace.getSnapshot();
      const record = snapshot.sessions.find((session) => session.id === sessionId);
      if (!record || snapshot.activeId === sessionId) return false;
      const owner = host.authority?.acquire({
        kind: 'close',
        outgoing: host.getCurrentState(),
        targetId: record.data.documentId,
        transition: 'parked',
      });
      if (host.authority && !owner) return false;
      try {
        return closeParked(sessionId, record.data.documentId, owner ?? undefined).ok;
      } finally {
        owner?.release();
      }
    },
  };
}
