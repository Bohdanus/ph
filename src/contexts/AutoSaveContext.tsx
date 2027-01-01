import { noteDocumentRequest } from '../hooks/document-requests.ts';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { useStore } from './StoreContext.tsx';
import { useUnsavedChanges } from './UnsavedChangesContext.tsx';
import { useOptionalFile } from './useFile.tsx';
import { discardUnpublished, outcomeOf, outcomeOfFailure, type OpenCustody } from './open-decode-lane.ts';
import type { ImageUploadResponse } from './useFile.tsx';
import { useLayers } from './useLayer.ts';
import { useCurrentTool } from './useCurrentTool.tsx';
import { useEditorWorkspace, type EditorWorkspace } from './WorkspaceContext.tsx';
import { documentImportRevision, useApp } from '../hooks/useApp.ts';
import { savePsd, loadPsd } from './psd-utils.ts';
import { psdBackgroundMarker } from './psd-background.ts';
import {
  loadAutosave,
  saveAutosave,
  clearAutosave,
  clearAutosaveIfCurrent,
  isAutosaveAvailable,
} from './autosave-storage.ts';
import type { AutosaveMetadata } from './autosave-storage.ts';
import { claimSlotOwnership, type SlotOwnership } from './autosave-slot-ownership.ts';
import { beginAutosaveActivity } from './autosave-activity.ts';
import { textLayerEditTarget } from './text-layer-edit.ts';
import AutoSaveRecoveryBanner from '../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx';
import { isTextToolArgs } from '../util/typeGuards.ts';
import type { TextToolArgs } from '../tools/text.ts';

const AUTOSAVE_DEBOUNCE_MS = 1000;
const AUTOSAVE_MIN_INTERVAL_MS = 10_000;
// While a History navigation has moved the logical state but its pixels are not accepted yet (PEWORK-302), the
// store state is provisional: autosave neither captures nor writes it. The end of that navigation is a ref flip
// in the store with no render, so autosave asks again at this interval until it has ended.
const AUTOSAVE_PROVISIONAL_RECHECK_MS = 500;
// A navigation that never settles (an error path in the store that leaves its attempt pending) must not make autosave
// ask every 500 ms forever without a word. After this long on one document revision the provider says so once and
// asks at the slower interval; the last accepted state stays stored, and the end of the navigation, a newer revision
// or a replaced document ends the wait.
const AUTOSAVE_PROVISIONAL_ADVISORY_AFTER_MS = 60_000;
const AUTOSAVE_PROVISIONAL_SLOW_RECHECK_MS = 5000;
// Backoff for retrying a failed startup read of the stored slot (PEWORK-66): doubles from the base up
// to the cap, for as long as the provider is mounted.
const STARTUP_READ_RETRY_BASE_MS = 500;
const STARTUP_READ_RETRY_MAX_MS = 30_000;
// PEWORK-1569: how long the editor waits, visibly, for the first startup read. It is not a failure limit.
const STARTUP_CHECK_WAIT_MS = 10_000;
// PEWORK-1651: how long a tab that does not own the recovery slot yet waits before it says so. A reload is granted the
// slot as soon as the page it replaces is gone; the notice is for a tab that is really behind another one.
const SLOT_NOTICE_GRACE_MS = 1500;
const SLOT_WAITING_NOTICE =
  'Another editor tab keeps the recovery copy, so this tab does not autosave. Saving and editing are not affected. This tab takes over autosave when that tab is closed.';
// PEWORK-1604: the tab owns the slot but its start-up read has gone unanswered, or kept failing, past the visible wait.
export const RECOVERY_UNRESOLVED_NOTICE =
  'Automatic recovery saving is paused while the existing recovery copy is checked. Save your work manually.';
const SLOT_UNSUPPORTED_NOTICE =
  'This browser cannot give one tab the recovery copy exclusively, so nothing is autosaved here. Saving and editing are not affected.';
/**
 * One claim of the recovery slot and the life of the provider effect that made it (PEWORK-1651). `retired` is set the moment
 * that effect is cleaned up, before the lock is given back behind the operations already started: an operation that has
 * not started by then, or one that captured this grant earlier, never starts under it, nor under the grant of a remount.
 */
interface SlotGrant {
  readonly ownership: SlotOwnership;
  retired: boolean;
}
/** A write or delete of the recovery slot was asked for by a tab that does not own it. */
class SlotNotOwnedError extends Error {
  constructor() {
    super('This tab does not own the recovery slot');
    this.name = 'SlotNotOwnedError';
  }
}
/**
 * An attempt that stopped before it encoded or rasterized because the state it was taken for is no longer the one to save, the
 * slot is no longer its own, or a navigation began meanwhile (PEWORK-1649, PEMSG-7530). It is not a failure: nothing was
 * allocated for the encode. A state that moved on is asked for again by the tick that moved it, and a navigation by the finally block;
 * a grant that was retired asks nothing, as the refusal of its write always did, and the grant that replaced it asks for itself.
 */
class AutosaveNoLongerWantedError extends Error {
  constructor() {
    super('This autosave is no longer wanted');
    this.name = 'AutosaveNoLongerWantedError';
  }
}
// Shown on the recovery prompt when retiring a replaced document's copy failed (PEWORK-1067).
const RETIRE_FAILED_MESSAGE = 'Could not clear the recovery copy of the replaced document. Please try again.';
// Said when Recover finds that the offered copy is no longer stored (PEWORK-2050).
const COPY_GONE_NOTICE = 'The recovery copy is no longer stored, so nothing was recovered.';

/** Whether two records describe the same stored copy, not merely the same document. */
function sameAutosaveCopy(left: AutosaveMetadata, right: AutosaveMetadata): boolean {
  return (
    left.savedAt === right.savedAt &&
    left.documentId === right.documentId &&
    left.documentRevision === right.documentRevision &&
    left.branchRevision === right.branchRevision &&
    left.historyIndex === right.historyIndex
  );
}

function textDraftContentKey(args: TextToolArgs): string {
  const { rect, editingLayerId, placeholderUntouched, ...content } = args;
  void rect;
  void editingLayerId;
  void placeholderUntouched;
  return JSON.stringify(
    Object.fromEntries(Object.entries(content).sort(([left], [right]) => left.localeCompare(right)))
  );
}

function sameTextRect(left: TextToolArgs['rect'], right: TextToolArgs['rect']): boolean {
  if (!left || !right) return left === right;
  return left.x1 === right.x1 && left.y1 === right.y1 && left.x2 === right.x2 && left.y2 === right.y2;
}

/** The document a Recover published, and the stored copy it was opened from (PEWORK-1425). */
interface RecoveredImport {
  readonly documentId: string;
  readonly metadata: AutosaveMetadata;
}

/** The multi-photo workspace, or null where the provider is mounted without one. */
function useOptionalWorkspace(): EditorWorkspace | null {
  try {
    return useEditorWorkspace();
  } catch {
    return null;
  }
}

export interface AutoSaveContextType {
  isAutosaveAvailable: boolean;
  isCheckingAutosave: boolean;
  pendingAutosave: boolean;
  autosaveMetadata: AutosaveMetadata | null;
  recoverFromAutosave: () => Promise<void>;
  dismissAutosave: () => Promise<void>;
}

const AutoSaveContext = createContext<AutoSaveContextType | undefined>(undefined);

function useVersionedDirtyKey(
  hasImage: boolean,
  hasUnsavedChanges: boolean,
  documentId: string,
  branchRevision: number,
  historyIndex: number,
  textDraftKey: string
): string {
  return useMemo(
    () => `${hasImage}|${hasUnsavedChanges}|${documentId}|${branchRevision}|${historyIndex}|${textDraftKey}`,
    [hasImage, hasUnsavedChanges, documentId, branchRevision, historyIndex, textDraftKey]
  );
}

export const AutoSaveProvider = ({ children }: PropsWithChildren) => {
  const [
    {
      hasImage,
      hasUnsavedChanges,
      fileName,
      totalSize,
      documentFrame,
      documentResolution,
      documentId,
      documentRevision,
      branchRevision = 0,
      historyIndex,
      toolName,
      color,
      backgroundColor,
      layers,
      hasPendingHistoryReplayPresentation,
      isWorkspaceShell,
    },
  ] = useStore();
  const { toolArgs, getToolArgsForCommit } = useCurrentTool();
  // Text drafts live outside StoreContext, so include changed content in the autosave version directly.
  const committedToolArgs = getToolArgsForCommit('text') ?? toolArgs;
  let textDraftKey = '';
  if (toolName === 'text' && isTextToolArgs(committedToolArgs) && committedToolArgs.rect) {
    if (!committedToolArgs.editingLayerId) {
      if (committedToolArgs.text && committedToolArgs.placeholderUntouched !== true)
        textDraftKey = JSON.stringify(committedToolArgs);
    } else {
      const activeLayer = layers[committedToolArgs.editingLayerId];
      const originalArgs =
        activeLayer?.source?.kind === 'tool' && isTextToolArgs(activeLayer.source.args)
          ? activeLayer.source.args
          : null;
      const originalEditorRect = activeLayer ? textLayerEditTarget(activeLayer, documentFrame)?.args.rect : undefined;
      if (
        originalArgs &&
        (textDraftContentKey(committedToolArgs) !== textDraftContentKey(originalArgs) ||
          (originalEditorRect && !sameTextRect(committedToolArgs.rect, originalEditorRect)))
      ) {
        textDraftKey = JSON.stringify(committedToolArgs);
      }
    }
  }
  const hasUnsavedWork = hasUnsavedChanges || textDraftKey !== '';

  const storeRef = useRef({
    hasImage,
    hasUnsavedChanges,
    fileName,
    totalSize,
    documentFrame,
    documentResolution,
    documentId,
    documentRevision,
    branchRevision,
    historyIndex,
    toolName,
    color,
    backgroundColor,
    layers,
  });
  const hasPendingReplayRef = useRef(hasPendingHistoryReplayPresentation);

  const { getLayersForAutosave } = useLayers();
  const getLayersForAutosaveRef = useRef(getLayersForAutosave);

  const { setImageFromUpload } = useApp();
  const setImageFromUploadRef = useRef(setImageFromUpload);
  const { requestReplacement } = useUnsavedChanges();
  const requestReplacementRef = useRef(requestReplacement);
  // PEWORK-1672: Recover is one more command that opens a document, so it takes the same one open custody as File > Open, a drop
  // and Add Photo, before its first question. Without a FileProvider above there is nothing to share and nothing is held.
  const fileApi = useOptionalFile();
  const reserveOpen = fileApi?.reserveOpen;
  const beginOpen = fileApi?.beginOpen;

  const workspace = useOptionalWorkspace();
  // PEWORK-1425: set when a Recover publishes its document, until the save effect has decided whose the copy is. It is
  // decided from committed documents compared with the receipt's own id, never from whichever document is live later.
  const pendingImportRef = useRef<RecoveredImport | null>(null);
  // The import whose Recover has finished. The commit that carries it shows every replacement made before that point.
  const [finishedImport, setFinishedImport] = useState<RecoveredImport | null>(null);

  const [autosaveMetadata, setAutosaveMetadata] = useState<AutosaveMetadata | null>(null);
  // Set when an edit takes the offer down, so a Recover that then opens nothing can put it back.
  const offerTakenDownRef = useRef(false);
  const [isCheckingAutosave, setIsCheckingAutosave] = useState(() => isAutosaveAvailable());
  // PEWORK-66: the stored slot may hold a copy from an earlier session that the user has not been able
  // to act on yet. While this hold is set, nothing in this session may overwrite or delete that slot:
  // no autosave write and no clear on Save, Text Cancel or a document switch. It is set from mount
  // until a startup read succeeds (a failed read is retried and keeps it), and stays set if the check
  // found a copy while the current document already had unsaved work (the offer arrived after the work
  // began, so editing on was not a choice made with the offer in view). It is lifted when a read
  // confirms the slot is empty, when the offer
  // appears before any unsaved work, on a Recover that opens the copy, and on a Dismiss that deleted
  // it. Lifting it re-runs the save effect, so work made during the hold is then saved normally.
  const [recoveryHold, setRecoveryHoldState] = useState(() => isAutosaveAvailable());
  const recoveryHoldRef = useRef(recoveryHold);
  // Set when the check found a copy: the save effect of the commit that shows the offer decides the
  // hold from that commit's own `hasUnsavedWork` (a ref read in the promise could be one commit old).
  const decideHoldRef = useRef(false);
  const setRecoveryHold = useCallback((value: boolean) => {
    recoveryHoldRef.current = value;
    setRecoveryHoldState(value);
  }, []);
  // A copy that was never in view (another tab's checkpoint that replaced the one on offer) is held until the user has
  // answered for it. A hold decision of the commit that showed the first offer may still be waiting for its effect: it
  // is about that offer, so it ends here and cannot lift this hold.
  const holdUnseenCopy = useCallback(() => {
    decideHoldRef.current = false;
    setRecoveryHold(true);
  }, [setRecoveryHold]);
  const [pendingAutosave, setPendingAutosave] = useState(false);
  const [recovering, setRecovering] = useState(false);
  // The one answer to the offer that is under way: Recover from the moment it is asked for until it has opened the copy, been
  // refused, or failed, and Dismiss from its click until its delete has an answer. The claim is taken synchronously, before
  // the first question or storage await, so the other answer (or the same one clicked twice) starts nothing beside it.
  const recoveryIntentRef = useRef<object | null>(null);
  const [dismissing, setDismissing] = useState(false);
  // The discard question is its own modal; two open focus-trapping dialogs pull focus from each other
  // without end, so the offer steps aside while it is asked and returns if the answer is no.
  const [askingDiscard, setAskingDiscard] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSavedVersionRef = useRef<string | null>(null);
  const storedVersionRef = useRef<string | null>(null);
  const lastSaveTimeRef = useRef(0);
  const savingRef = useRef(false);
  const unmountedRef = useRef(false);
  const provisionalWaitRef = useRef<{
    documentId: string;
    documentRevision: number;
    since: number;
    advised: boolean;
  } | null>(null);
  const saveAgainRef = useRef(false);
  const recoveringRef = useRef(false);
  const prevHadUnsavedWorkRef = useRef(hasUnsavedWork);
  const prevDocumentIdRef = useRef(documentId);
  const performAutosaveRef = useRef<(() => void) | null>(null);
  const storageOperationsRef = useRef<Promise<void>>(Promise.resolve());
  const autosaveGenerationRef = useRef(0);
  // PEWORK-1067: the copy in the slot that belongs to a document of this session, as far as this session knows: the
  // last copy its autosave committed, or the copy a Recover opened the live document from. When that document is
  // replaced (an explicit Discard then New, Open or drop, or a Recover of another copy) exactly this copy is retired,
  // by an atomic compare-delete, whether or not the replacement is itself unsaved work. Nothing else is deleted.
  const ownedCopyRef = useRef<{ documentId: string; metadata: AutosaveMetadata } | null>(null);
  // PEWORK-1067: a replaced document's copy whose retirement FAILED while newer unsaved work was live. There is no
  // non-blocking notice surface in the app, and the recovery prompt is a modal, so it is not put over that work.
  // Instead the copy stays in the slot (a reload still offers it), the failure is logged, and it is retried: the
  // next successful autosave of the live document supersedes it in the single slot (this ref is then cleared), and
  // the next replacement's retirement includes it. A retry that fails with no unsaved work live surfaces it on the
  // recovery prompt with the error, as a failure on a clean replacement does at once.
  const failedRetireRef = useRef<AutosaveMetadata | null>(null);

  const enqueueStorageOperation = useCallback((operation: () => Promise<void>) => {
    const queuedOperation = storageOperationsRef.current.then(operation, operation);
    storageOperationsRef.current = queuedOperation.then(
      () => undefined,
      () => undefined
    );
    return queuedOperation;
  }, []);

  // PEWORK-1651: the one writer of the slot is the tab that holds its lock. Nothing is encoded, written or deleted
  // without it; reading the slot is not asked for before it either (see the start-up effect). Without autosave
  // storage there is nothing to own.
  const slotGrantRef = useRef<SlotGrant | null>(null);
  const [slotNotice, setSlotNotice] = useState<'waiting' | 'unsupported' | 'unresolved' | null>(null);
  // PEWORK-1775: the notice can be put away, in this tab and for this warning only. A different warning, or the same one
  // after recovery came back, is said again. Nothing about ownership or storage follows from it.
  const [dismissedNotice, setDismissedNotice] = useState<typeof slotNotice>(null);
  if (dismissedNotice !== null && dismissedNotice !== slotNotice) setDismissedNotice(null);
  // PEWORK-2050: put away by the user, or by the next offer.
  const [copyGone, setCopyGone] = useState(false);
  if (copyGone && autosaveMetadata) setCopyGone(false);
  // A keyboard press takes focus to the control that replaces the one pressed. A pointer press does not, so that the
  // next Space still pans the picture instead of pressing the chip.
  const focusNoticeControl = useRef(false);
  const takeNoticeFocus = useCallback((node: HTMLButtonElement | null) => {
    if (!node || !focusNoticeControl.current) return;
    focusNoticeControl.current = false;
    node.focus();
  }, []);
  // `grant` is what the caller captured when it began (before it encoded, asked or queued anything): only that grant, not
  // retired by the provider's teardown and still the owner, may use the slot. A remount makes a new grant and retires the
  // old one, so the new one cannot authorize what the old one began, even for the same document and dirty key.
  const holdsSlotLock = useCallback(
    (grant: SlotGrant | null) => (grant ? grant.ownership.state() === 'owner' : !isAutosaveAvailable()),
    []
  );
  const mayUseSlot = useCallback(
    (grant: SlotGrant | null) => (grant ? !grant.retired : true) && holdsSlotLock(grant),
    [holdsSlotLock]
  );
  const enqueueOwnedStorageOperation = useCallback(
    (operation: () => Promise<void>, grant: SlotGrant | null = slotGrantRef.current) =>
      enqueueStorageOperation(async () => {
        // The turn of a queued operation: one that was already started before the teardown has settled by now or is
        // being waited for; one that has not started is refused.
        if (!mayUseSlot(grant)) throw new SlotNotOwnedError();
        await operation();
      }),
    [enqueueStorageOperation, mayUseSlot]
  );

  const clearStoredAutosave = useCallback(() => {
    autosaveGenerationRef.current += 1;
    storedVersionRef.current = null;
    return enqueueOwnedStorageOperation(async () => {
      await clearAutosave();
      storedVersionRef.current = null;
    });
  }, [enqueueOwnedStorageOperation]);

  useLayoutEffect(() => {
    storeRef.current = {
      hasImage,
      hasUnsavedChanges,
      fileName,
      totalSize,
      documentFrame,
      documentResolution,
      documentId,
      documentRevision,
      branchRevision,
      historyIndex,
      toolName,
      color,
      backgroundColor,
      layers,
    };
    hasPendingReplayRef.current = hasPendingHistoryReplayPresentation;
    getLayersForAutosaveRef.current = getLayersForAutosave;
    setImageFromUploadRef.current = setImageFromUpload;
    requestReplacementRef.current = requestReplacement;
  }, [
    hasImage,
    hasUnsavedChanges,
    fileName,
    totalSize,
    documentFrame,
    documentResolution,
    documentId,
    documentRevision,
    branchRevision,
    historyIndex,
    toolName,
    color,
    backgroundColor,
    layers,
    hasPendingHistoryReplayPresentation,
    getLayersForAutosave,
    setImageFromUpload,
    requestReplacement,
  ]);

  useEffect(() => {
    if (!isAutosaveAvailable()) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    // A failed read says nothing about the slot: a copy may be there that the user has not been
    // offered. So a failure ends only the visible check (the editor must not wait on storage) and keeps
    // the hold: no write and no clear until a read succeeds. The read is retried with a capped backoff;
    // a retry that finds the copy offers it exactly as a first read would, and one that confirms the
    // slot is empty lifts the hold.
    // A read that does not settle at all (an open queued behind another tab's pending delete or upgrade
    // fires no event) ends the visible check too, after `STARTUP_CHECK_WAIT_MS`, on the same terms: the
    // hold stays, nothing is retried or opened again, and the same read's late answer is handled as usual.
    const waitTimer = setTimeout(() => setIsCheckingAutosave(false), STARTUP_CHECK_WAIT_MS);
    const check = () => {
      loadAutosave().then(
        (record) => {
          if (cancelled) return;
          clearTimeout(waitTimer);
          if (unresolvedTimer) clearTimeout(unresolvedTimer);
          setIsCheckingAutosave(false);
          setSlotNotice((current) => (current === 'unresolved' ? null : current));
          if (record) {
            // A found copy keeps the hold until the save effect has decided it (see `decideHoldRef`). It is raised here too: a
            // replay of the provider's effects reads again after an earlier decision lowered it, and a copy that is on offer
            // while this tab has unsaved work must not be written over until the user has answered.
            setRecoveryHold(true);
            decideHoldRef.current = true;
            setAutosaveMetadata(record.metadata);
          } else {
            setRecoveryHold(false);
          }
        },
        (error) => {
          if (cancelled) return;
          if (failures === 0) console.error('AutoSave: Failed to check for existing autosave', error);
          clearTimeout(waitTimer);
          setIsCheckingAutosave(false);
          const delay = Math.min(STARTUP_READ_RETRY_BASE_MS * 2 ** failures, STARTUP_READ_RETRY_MAX_MS);
          failures += 1;
          retryTimer = setTimeout(check, delay);
        }
      );
    };
    // PEWORK-1651: the slot is read, offered, written and deleted only by the tab that owns it. A tab that does not own it
    // yet queues behind the owner (never takes it from it): the editor is not held up (the visible check ends as for a read
    // that does not settle), the recovery hold stays, so nothing is encoded, written, deleted or offered, and the read
    // happens when the slot is granted, with the same terms as any start-up read.
    const ownership = claimSlotOwnership();
    const grant: SlotGrant = { ownership, retired: false };
    slotGrantRef.current = grant;
    let started = false;
    let unresolvedTimer: ReturnType<typeof setTimeout> | null = null;
    const begin = () => {
      if (started || cancelled) return;
      started = true;
      // Its own timer: a failed read ends the visible wait at once, and a quick retry should say nothing.
      unresolvedTimer = setTimeout(() => setSlotNotice('unresolved'), STARTUP_CHECK_WAIT_MS);
      check();
    };
    const stopListening = ownership.subscribe((next) => {
      if (cancelled) return;
      setSlotNotice(next === 'unsupported' ? 'unsupported' : null);
    });
    let noticeTimer: ReturnType<typeof setTimeout> | null = null;
    if (ownership.state() === 'owner') {
      begin();
    } else if (ownership.state() === 'waiting') {
      noticeTimer = setTimeout(() => {
        if (cancelled || ownership.state() !== 'waiting') return;
        // Said out loud, so the start page is not kept behind "checking" for the rest of the usual wait.
        clearTimeout(waitTimer);
        setIsCheckingAutosave(false);
        setSlotNotice('waiting');
      }, SLOT_NOTICE_GRACE_MS);
    }
    void ownership.decided.then((owned) => {
      if (cancelled) return;
      if (noticeTimer) clearTimeout(noticeTimer);
      if (owned) {
        begin();
        return;
      }
      // Never to be owned (no Web Locks, or the request was refused): no read and no write, said out loud; the editor
      // is not held up.
      clearTimeout(waitTimer);
      setIsCheckingAutosave(false);
      setSlotNotice(ownership.state() === 'unsupported' ? 'unsupported' : null);
    });
    return () => {
      cancelled = true;
      // Synchronously: nothing queued but not started, and nothing begun under this grant, starts after this point. The lock
      // itself is kept for what already started (below).
      grant.retired = true;
      stopListening();
      if (noticeTimer) clearTimeout(noticeTimer);
      if (unresolvedTimer) clearTimeout(unresolvedTimer);
      clearTimeout(waitTimer);
      if (retryTimer) clearTimeout(retryTimer);
      // The slot is given back only behind every operation of this tab already queued: the lock is what says that they
      // are the only ones. A tab that is still queued simply leaves the queue.
      void storageOperationsRef.current.then(() => ownership.release());
    };
  }, [setRecoveryHold]);

  const dirtyKey = useVersionedDirtyKey(
    hasImage,
    hasUnsavedChanges,
    documentId,
    branchRevision,
    historyIndex,
    textDraftKey
  );
  const dirtyKeyRef = useRef(dirtyKey);
  const hasUnsavedWorkRef = useRef(hasUnsavedWork);
  useLayoutEffect(() => {
    dirtyKeyRef.current = dirtyKey;
    hasUnsavedWorkRef.current = hasUnsavedWork;
  }, [dirtyKey, hasUnsavedWork]);

  /**
   * Retires the copy of a document that has just been replaced (PEWORK-1067), and, when `offered` is given, the
   * recovery copy that was on offer. One compare-delete transaction decides on the record it reads: anything else in
   * the slot (another tab's copy, a newer copy) is left byte-identical. The owned copy is read when the operation
   * runs, behind any write of the replaced document already queued, so a write that was in flight lands first and is
   * then retired; a write of it not yet queued is dropped by the dirty-key guard. A failed delete is not a success:
   * the copy stays in the slot (discoverable on the next load), the failure is logged, and when nothing newer is
   * being worked on it is offered again with the error so the user can retry the cleanup or recover it; otherwise it
   * is kept for a retry (see `failedRetireRef`).
   */
  const retireReplacedCopy = useCallback(
    (replacedDocumentId: string, offered: AutosaveMetadata | null) => {
      const grant = slotGrantRef.current;
      void enqueueStorageOperation(async () => {
        // A tab that does not own the slot never wrote a copy of its own and deletes nothing in it. A retirement queued before
        // the teardown still runs while the lock is held: it deletes only the exact copy this tab owns (compare-delete).
        if (!holdsSlotLock(grant)) return;
        const owned = ownedCopyRef.current?.documentId === replacedDocumentId ? ownedCopyRef.current : null;
        const earlierFailure = failedRetireRef.current;
        if (!owned && !offered && !earlierFailure) return;
        // `clearAutosaveIfCurrent` reports failures instead of rejecting; a rejection anyway is a failure too.
        const result = await clearAutosaveIfCurrent(
          ({ metadata }) =>
            (owned !== null && sameAutosaveCopy(metadata, owned.metadata)) ||
            (offered !== null && sameAutosaveCopy(metadata, offered)) ||
            (earlierFailure !== null && sameAutosaveCopy(metadata, earlierFailure))
        ).catch((cause: unknown) => ({ status: 'error' as const, cause }));
        if (result.status !== 'error') {
          if (owned && ownedCopyRef.current === owned) ownedCopyRef.current = null;
          if (failedRetireRef.current === earlierFailure) failedRetireRef.current = null;
          // PEWORK-1422: with the slot left empty, nothing counts as stored, so a photo switched back to (same dirty
          // key as before) is written again. Another tab's copy in the slot is left alone.
          if (result.status !== 'other-copy') {
            storedVersionRef.current = null;
            lastSavedVersionRef.current = null;
            // Not after unmount, nor under the recovery hold, where lifting the hold schedules it.
            const maySchedule = !unmountedRef.current && !recoveryHoldRef.current;
            if (maySchedule && hasUnsavedWorkRef.current && !saveTimerRef.current) {
              setPendingAutosave(true);
              saveTimerRef.current = setTimeout(() => {
                saveTimerRef.current = null;
                performAutosaveRef.current?.();
              }, AUTOSAVE_DEBOUNCE_MS);
            }
          }
          return;
        }
        console.error('AutoSave: Failed to retire the replaced document’s recovery copy', result.cause);
        const failed = owned?.metadata ?? offered ?? earlierFailure;
        if (hasUnsavedWorkRef.current) {
          failedRetireRef.current = failed;
          return;
        }
        failedRetireRef.current = null;
        setDismissError(RETIRE_FAILED_MESSAGE);
        setAutosaveMetadata(failed);
      });
    },
    [enqueueStorageOperation, holdsSlotLock]
  );

  useEffect(() => {
    // The offer of a found copy is in this commit: without unsaved work here, the user sees the offer
    // before any work begins, so the ordinary rule applies (editing on replaces the copy).
    // Only the ref is lifted: this same run then proceeds unheld, so no re-render is needed, and the
    // `recoveryHold` state (which exists only to re-run this effect) may stay stale-true harmlessly.
    if (decideHoldRef.current && autosaveMetadata) {
      decideHoldRef.current = false;
      if (!hasUnsavedWork) recoveryHoldRef.current = false;
    }

    const replacedDocumentId = prevDocumentIdRef.current;
    const documentChanged = replacedDocumentId !== documentId;

    const imported = pendingImportRef.current;
    if (imported) {
      const wasReplaced =
        documentChanged &&
        replacedDocumentId === imported.documentId &&
        // A parked photo is still open: leaving it is not giving up its copy.
        !workspace?.workspace.getSnapshot().sessions.some(({ data }) => data.documentId === imported.documentId);
      if (wasReplaced || finishedImport === imported) {
        pendingImportRef.current = null;
        recoveringRef.current = false;
        if (wasReplaced || documentId === imported.documentId) {
          if (wasReplaced) {
            // Shown, then replaced before Recover finished: its copy goes with it, as for any replaced document.
            retireReplacedCopy(imported.documentId, imported.metadata);
          } else {
            // The recovered copy is the opened document's only durable copy until its own autosave replaces it, so it
            // is that document's to retire if it is replaced in turn.
            ownedCopyRef.current = { documentId: imported.documentId, metadata: imported.metadata };
          }
          setAutosaveMetadata(null);
          setRecoveryHold(false);
        } else {
          // Another document is live and the imported one was parked or never shown. The copy belongs to neither the live
          // document nor this session, so it is offered again and nothing may write over it until the user answers.
          setRecoveryHold(true);
          setAutosaveMetadata(imported.metadata);
        }
      }
    }
    // Once the copy is settled, a finished import no longer quiets the warning: the offer may stand, or return, over
    // unsaved work that is not being saved.
    if (finishedImport && !pendingImportRef.current) setFinishedImport(null);

    // A replaced document's copy is retired now, also when the replacement is itself unsaved work (File > New starts
    // dirty): waiting for the replacement's first write left the discarded copy in the slot for up to 11 s, and a
    // reload in that window offered it again (PEWORK-1067). The copy on offer is retired with it only on the
    // pre-existing rule: a clean replacement, outside the recovery hold and outside a Recover in progress.
    if (documentChanged) {
      const retireOffered =
        hasImage && !hasUnsavedWork && !recoveringRef.current && !recoveryHoldRef.current ? autosaveMetadata : null;
      retireReplacedCopy(replacedDocumentId, retireOffered);
    }

    if (!hasImage) {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      prevHadUnsavedWorkRef.current = hasUnsavedWork;
      prevDocumentIdRef.current = documentId;
      return;
    }

    if (!hasUnsavedWork) {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      lastSavedVersionRef.current = dirtyKey;
      if (!recoveringRef.current) {
        // Only clear the autosave when the document was previously dirty (user
        // just saved) or when the document was replaced (user opened a new one).
        // On the initial mount neither condition holds, so the recovery banner
        // from a crashed previous session is preserved until the user acts on it.
        const wasDirty = prevHadUnsavedWorkRef.current;
        // During the recovery hold the slot holds a copy the user has not been able to act on (it may
        // not even have been offered yet): neither a Save, a Text Cancel nor a document switch may
        // delete it. This session never wrote the slot during the hold, so there is nothing of its own
        // to retire.
        if (!recoveryHoldRef.current && (wasDirty || documentChanged)) {
          // A replacement's copies were retired above, exactly; a Save or Text Cancel of the same document clears.
          if (!documentChanged) {
            void clearStoredAutosave().catch((error) => {
              // A clear that was queued when the provider went away is refused, not failed.
              if (error instanceof SlotNotOwnedError) return;
              console.error('AutoSave: Failed to clear stored autosave', error);
            });
          }
          setAutosaveMetadata(null);
          // Defensive: every path that shows the prompt again sets or resets the error first, so a stale one is
          // not reachable today; cleared here so a future path cannot show an old error (PEWORK-1067).
          setDismissError(null);
        }
      }
      prevHadUnsavedWorkRef.current = false;
      prevDocumentIdRef.current = documentId;
      return;
    }

    prevHadUnsavedWorkRef.current = true;
    prevDocumentIdRef.current = documentId;

    // No write may replace a copy under the recovery hold. The work stays dirty and unsaved here; when
    // the hold is lifted this effect runs again (`recoveryHold` is a dependency) and schedules it.
    if (recoveryHoldRef.current) {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      return;
    }

    if (dirtyKey === lastSavedVersionRef.current) return;

    // The user is actively editing. Dismiss any stale recovery banner from a
    // previous session — the autosave is about to be overwritten with the
    // current document's data. The setState is placed inside the `schedule`
    // helper (like setPendingAutosave) to avoid a direct synchronous call in the
    // effect body, which `react-hooks/set-state-in-effect` rejects.
    const dismissRecoveryBanner = () => {
      if (autosaveMetadata) {
        offerTakenDownRef.current = true;
        setAutosaveMetadata(null);
        setDismissError(null); // defensive, as in the clean branch above
      }
    };

    const now = Date.now();
    const timeSinceLastSave = now - lastSaveTimeRef.current;
    const waitRemaining = AUTOSAVE_MIN_INTERVAL_MS - timeSinceLastSave;

    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }

    const schedule = (delay: number) => {
      dismissRecoveryBanner();
      setPendingAutosave(true);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        performAutosaveRef.current?.();
      }, delay);
    };

    if (timeSinceLastSave < AUTOSAVE_MIN_INTERVAL_MS) {
      schedule(waitRemaining + AUTOSAVE_DEBOUNCE_MS);
    } else {
      schedule(AUTOSAVE_DEBOUNCE_MS);
    }
  }, [
    dirtyKey,
    hasImage,
    hasUnsavedWork,
    textDraftKey,
    autosaveMetadata,
    documentId,
    clearStoredAutosave,
    retireReplacedCopy,
    recoveryHold,
    setRecoveryHold,
    finishedImport,
    workspace,
    // Only to run again when Recover found the copy gone: the offer and the hold may both be down already, and work
    // whose save came up during that read is still waiting (PEWORK-2050).
    copyGone,
  ]);

  /** True while a History navigation of the current document has moved the state but not yet had its pixels accepted. */
  const isStateProvisional = useCallback(() => {
    const current = storeRef.current;
    return hasPendingReplayRef.current?.(current.documentId, current.documentRevision) === true;
  }, []);

  /** Ask again shortly: the end of a navigation changes a ref, not the store state, so nothing re-renders. */
  const recheckAfterProvisional = useCallback(() => {
    if (unmountedRef.current) return;
    const { documentId: waitingDocumentId, documentRevision: waitingRevision } = storeRef.current;
    const now = Date.now();
    let wait = provisionalWaitRef.current;
    if (wait?.documentId !== waitingDocumentId || wait.documentRevision !== waitingRevision) {
      wait = { documentId: waitingDocumentId, documentRevision: waitingRevision, since: now, advised: false };
      provisionalWaitRef.current = wait;
    }
    if (!wait.advised && now - wait.since >= AUTOSAVE_PROVISIONAL_ADVISORY_AFTER_MS) {
      wait.advised = true;
      console.warn(
        'AutoSave: a History navigation of this document has not settled for over a minute. The last accepted state stays stored; nothing newer is saved until it settles or the document changes.'
      );
    }
    setPendingAutosave(true);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(
      () => {
        saveTimerRef.current = null;
        performAutosaveRef.current?.();
      },
      wait.advised ? AUTOSAVE_PROVISIONAL_SLOW_RECHECK_MS : AUTOSAVE_PROVISIONAL_RECHECK_MS
    );
  }, []);

  const performAutosave = useCallback(() => {
    // Not owning the slot is refused before anything is encoded (PEWORK-1651); the hold normally says so first.
    const grant = slotGrantRef.current;
    if (recoveringRef.current || recoveryHoldRef.current || !mayUseSlot(grant)) return;
    if (!hasUnsavedWorkRef.current) {
      provisionalWaitRef.current = null;
      setPendingAutosave(false);
      return;
    }
    if (dirtyKeyRef.current === storedVersionRef.current) {
      provisionalWaitRef.current = null;
      setPendingAutosave(false);
      return;
    }
    if (savingRef.current) {
      saveAgainRef.current = true;
      return;
    }
    // A provisional state is never captured: nothing is encoded, queued or written for it (PEWORK-302).
    if (isStateProvisional()) {
      recheckAfterProvisional();
      return;
    }
    provisionalWaitRef.current = null;
    savingRef.current = true;
    setPendingAutosave(true);

    const currentDirtyKey = dirtyKeyRef.current;
    const generation = autosaveGenerationRef.current;
    const currentStore = storeRef.current;
    let writeSucceeded = false;
    let autosaveLayers: ReturnType<typeof getLayersForAutosave>;
    try {
      autosaveLayers = getLayersForAutosaveRef.current();
    } catch (error) {
      console.error('AutoSave: Failed to prepare document layers', error);
      savingRef.current = false;
      setPendingAutosave(false);
      return;
    }
    if (!autosaveLayers) {
      savingRef.current = false;
      setPendingAutosave(false);
      return;
    }
    // The PSD cannot say which layer is the Background, so the record says it beside the PSD.
    const background = psdBackgroundMarker(autosaveLayers);
    const endActivity = beginAutosaveActivity();

    /**
     * Asked before the encode starts and again once the codec is loaded, the last point before the rasterization that allocates:
     * a grant retired (or replaced) since the capture, a state that moved on or a navigation means no encode is started
     * (the questions the buffer is asked on its way to the queue, asked early; a hold is asked after the encode, as before).
     */
    const mayEncode = () => {
      if (
        generation !== autosaveGenerationRef.current ||
        currentDirtyKey !== dirtyKeyRef.current ||
        !hasUnsavedWorkRef.current ||
        !mayUseSlot(grant)
      ) {
        return false;
      }
      if (isStateProvisional()) {
        saveAgainRef.current = true;
        return false;
      }
      return true;
    };

    void Promise.resolve()
      .then(() => {
        if (!mayEncode()) throw new AutosaveNoLongerWantedError();
        return savePsd(
          autosaveLayers,
          currentStore.totalSize,
          currentStore.documentFrame,
          () => {
            if (!mayEncode()) throw new AutosaveNoLongerWantedError();
            return undefined;
          },
          currentStore.documentResolution
        );
      })
      .then(async (buffer) => {
        if (
          generation !== autosaveGenerationRef.current ||
          currentDirtyKey !== dirtyKeyRef.current ||
          !hasUnsavedWorkRef.current
        ) {
          return;
        }
        // A navigation began while this accepted state was being encoded: do not queue it. The finally block
        // asks again once the navigation has ended.
        if (isStateProvisional()) {
          saveAgainRef.current = true;
          return;
        }
        // Held or not the owner by now: the encoded bytes are dropped, never queued.
        if (recoveryHoldRef.current || !mayUseSlot(grant)) return;
        const metadata: AutosaveMetadata = {
          fileName: currentStore.fileName,
          documentId: currentStore.documentId,
          documentRevision: currentStore.documentRevision,
          branchRevision: currentStore.branchRevision,
          historyIndex: currentStore.historyIndex,
          toolName: currentStore.toolName,
          color: currentStore.color,
          backgroundColor: currentStore.backgroundColor,
          totalSize: currentStore.totalSize,
          documentFrame: currentStore.documentFrame,
          savedAt: Date.now(),
          ...(background ? { background } : {}),
        };
        await enqueueOwnedStorageOperation(async () => {
          if (
            generation !== autosaveGenerationRef.current ||
            currentDirtyKey !== dirtyKeyRef.current ||
            !hasUnsavedWorkRef.current
          ) {
            return;
          }
          // Re-checked at the last point before the storage transaction starts.
          if (isStateProvisional()) {
            saveAgainRef.current = true;
            return;
          }
          // A hold taken while this write waited its turn (Dismiss found another copy) is about a copy
          // this write would replace unseen: nothing is written and nothing is acknowledged as saved. The lifted hold
          // schedules a fresh save of the then current state.
          if (recoveryHoldRef.current) return;
          await saveAutosave({ metadata, buffer });
          // Committed: this is now the copy in the slot, and it belongs to the document it was taken from. It also
          // superseded any copy whose retirement failed earlier: the slot holds one record.
          ownedCopyRef.current = { documentId: metadata.documentId, metadata };
          failedRetireRef.current = null;
          if (generation === autosaveGenerationRef.current) {
            storedVersionRef.current = currentDirtyKey;
          }
          writeSucceeded = true;
        }, grant);
        // Only a state that was really written counts as saved: a refused provisional state must neither mark
        // itself saved nor restart the minimum interval, or the accepted state after it would wait for that.
        if (
          writeSucceeded &&
          generation === autosaveGenerationRef.current &&
          currentDirtyKey === dirtyKeyRef.current &&
          hasUnsavedWorkRef.current
        ) {
          lastSaveTimeRef.current = Date.now();
          lastSavedVersionRef.current = currentDirtyKey;
        }
      })
      .catch((error) => {
        // Giving the slot back while a save was in flight is not a failure: the save is simply not made.
        if (error instanceof SlotNotOwnedError || error instanceof AutosaveNoLongerWantedError) return;
        console.error('AutoSave: Failed to serialize or store document', error);
      })
      .finally(() => {
        endActivity();
        savingRef.current = false;
        setPendingAutosave(false);
        const shouldSaveAgain = saveAgainRef.current;
        saveAgainRef.current = false;
        // The follow-up is a request to look again, not work of this attempt: it starts nothing under a grant that is gone, because
        // `performAutosave` asks the grant that is current for the slot, for the state and for the navigation before it captures
        // anything, and a request that nobody could carry out would be lost with the attempt that held it (PEMSG-7530).
        if (
          hasUnsavedWorkRef.current &&
          dirtyKeyRef.current !== storedVersionRef.current &&
          (shouldSaveAgain || writeSucceeded)
        ) {
          performAutosaveRef.current?.();
        }
      });
  }, [enqueueOwnedStorageOperation, isStateProvisional, mayUseSlot, recheckAfterProvisional]);

  useEffect(() => {
    performAutosaveRef.current = performAutosave;
  }, [performAutosave]);

  const recoverFromAutosave = useCallback(async () => {
    // PEWORK-581: the workspace shell takes no recovered document; the offer and its copy stay.
    // The grant is captured before anything is asked or read: a recovery begun under a grant that has since ended (the provider
    // was torn down while the question was open, or a remount took a new grant) reads, decodes and publishes nothing.
    const grant = slotGrantRef.current;
    if (
      !autosaveMetadata ||
      recoveringRef.current ||
      recoveryIntentRef.current ||
      isWorkspaceShell() ||
      !mayUseSlot(grant)
    ) {
      return;
    }
    // The first admitted command wins (PEWORK-1672): the one open custody is taken synchronously, before the request is counted
    // or any question is asked. When an Open, a drop or an Add Photo holds it, nothing happens and the lane has told the user who
    // does; the offer and its copy stay for the next click.
    const hold = reserveOpen ? reserveOpen() : null;
    if (reserveOpen && !hold) return;
    // What ends the custody the hold became, once the copy is being read; both are given back from every exit below.
    let custodyEnd: OpenCustody | null = null;
    const giveBackCustody = () => {
      hold?.release();
      custodyEnd?.();
    };
    const intent = {};
    recoveryIntentRef.current = intent;
    const offered = autosaveMetadata;
    // Whoever ends this attempt gives back only the claim it took, never a newer attempt's.
    const releaseIntent = () => {
      if (recoveryIntentRef.current === intent) recoveryIntentRef.current = null;
    };
    noteDocumentRequest();
    // Under the recovery hold the current document's unsaved work was never autosaved, so replacing
    // it silently would lose it: ask exactly as opening any other document does.
    // The banner steps aside for the question, here and when it is asked again.
    const whileAsking = async <T,>(question: () => Promise<T>): Promise<T> => {
      setAskingDiscard(true);
      try {
        return await question();
      } finally {
        setAskingDiscard(false);
      }
    };
    let approval: Awaited<ReturnType<typeof requestReplacementRef.current>>;
    try {
      approval = await whileAsking(() => requestReplacementRef.current('open-document'));
    } catch (error) {
      releaseIntent();
      giveBackCustody();
      throw error;
    }
    // The consent was asked while this grant could end: the slot is not read for a recovery that no longer has it.
    if (!approval || recoveringRef.current || !mayUseSlot(grant)) {
      releaseIntent();
      giveBackCustody();
      return;
    }
    // The question is answered yes: the hold becomes the custody of this recovery's own read, decode and import, which ends only
    // when the import has settled. A hold the lane no longer recognises (its provider went away while the question was open)
    // starts nothing.
    if (hold && beginOpen) {
      custodyEnd = beginOpen(hold, offered.fileName);
      if (!custodyEnd) {
        releaseIntent();
        giveBackCustody();
        return;
      }
    }

    // Any document replacement the user starts after this point wins over this recovery.
    const startedAtRevision = documentImportRevision();
    setDismissError(null);
    setRecovering(true);
    recoveringRef.current = true;
    offerTakenDownRef.current = false;
    // Until the copy is opened, or found to be gone, it is still the one on offer.
    let copyUnopened = true;
    let published: RecoveredImport | null = null;
    // Another tab's newer checkpoint replaced the offered copy while the offer was open: it is shown instead, and nothing of
    // the offered copy is opened, replaced or deleted (PEWORK-95).
    let refreshedOffer: AutosaveMetadata | null = null;
    // The read answered this very click and found no copy at all (PEWORK-2050).
    let offeredIsGone = false;
    // A request that a newer replacement overtook, or that the provider's teardown ended, decodes nothing: the copy and its
    // offer stay as they were (PEWORK-95).
    let abandoned = false;
    // The grant is part of what is wanted: a replay of the provider's effects (same refs, mounted again, a new grant) is not
    // the click this attempt answers, so only the grant it began under may carry the read, the decode and the publication on.
    //
    // So is the custody this attempt took: when the lane that gave it is torn down (an effect replay of the file provider with the
    // store and the grant untouched) the attempt is not wanted any more, while the custody itself stays until it is ended below.
    const custodyIsLive = () => custodyEnd === null || custodyEnd.isLive();
    const isWanted = () => {
      abandoned =
        unmountedRef.current ||
        isWorkspaceShell() ||
        documentImportRevision() !== startedAtRevision ||
        !mayUseSlot(grant) ||
        !custodyIsLive();
      return !abandoned;
    };
    // What this attempt decoded, and what its import said became of it: when the import opened nothing from it (it answered false,
    // or failed with an error it marked as before publication) the pixels are nobody's and are given back below; accepted or not
    // known leaves them (PEWORK-1672, PEMSG-7471).
    let decoded: ImageUploadResponse | null = null;
    let importOutcome: ReturnType<typeof outcomeOf>;
    try {
      const record = await loadAutosave();
      // Parked, overtaken or torn down while the copy was read: decode nothing.
      const wanted = isWanted();
      if (!record) {
        // A completed read found nothing (a failed one throws, and keeps the offer and its hold).
        copyUnopened = false;
        offeredIsGone = wanted;
        return;
      }
      if (!wanted) return;
      // The question and the click were about the copy on offer, not about whatever the slot holds by now.
      if (!sameAutosaveCopy(record.metadata, offered)) {
        refreshedOffer = record.metadata;
        return;
      }

      const {
        size,
        layers: psdLayers,
        warnings,
        resolution,
      } = await loadPsd(record.buffer, {
        background: record.metadata.background,
        isWanted,
      });
      // What the decode returned is this attempt's own from this very line, whether or not it is still wanted: it is named before
      // anything can end the attempt, so a result that came back is never left unaccounted for (PEMSG-7499). A decode that ended
      // by throwing returned nothing to name; what it made stays with the decoder.
      decoded = { fileName: record.metadata.fileName, document: { size, layers: psdLayers, warnings, resolution } };
      // The decode may have outlasted the grant: no import warning, revision or conversion for an attempt that is no longer
      // this grant's. Nothing was opened from the canvases, so they are refused and given back below, as for a declined warning.
      if (!isWanted()) {
        importOutcome = 'refused';
        return;
      }
      // The recovered document is still unsaved work, so the stored copy is kept: it is the only
      // durable copy until a newer autosave of this document commits over it, or the user saves
      // or explicitly dismisses. Clearing it here lost the work on the next reload.
      // A declined import warning or a newer open publishes nothing: keep the prompt and the copy.
      importOutcome = outcomeOf(
        await setImageFromUploadRef.current(decoded, {
          hasUnsavedChanges: true,
          startedAtRevision,
          // The import moves the revision itself, so it is given the grant and not `isWanted`: a grant that ends while
          // layers are being converted stops the next conversion instead of waiting for the commit.
          callerIsLive: () => mayUseSlot(grant) && custodyIsLive(),
          // The recovery's own custody publishes it, so the Store's foreground gate admits the import (PEWORK-1749).
          ...(custodyEnd ? { runAsOwner: custodyEnd.runAsOwner } : {}),
          // Editing stays open while the copy decodes, so the yes is re-checked where the document is replaced.
          approval: {
            // A grant that ended after the question was answered makes the answer stale: the import then asks to renew it,
            // which a retired grant refuses without asking.
            isCurrent: () => mayUseSlot(grant) && custodyIsLive() && approval.isCurrent(),
            renew: async () =>
              mayUseSlot(grant) &&
              custodyIsLive() &&
              (await whileAsking(approval.renew)) &&
              mayUseSlot(grant) &&
              custodyIsLive(),
          },
          onPublished: ({ documentId: publishedId }) => {
            copyUnopened = false;
            published = { documentId: publishedId, metadata: record.metadata };
            pendingImportRef.current = published;
          },
        })
      );
    } catch (error) {
      if (decoded) importOutcome = outcomeOfFailure(error, decoded);
      // The abandoned decode is an answer, not a failure.
      if (!abandoned) console.error('AutoSave: Failed to recover document', error);
    } finally {
      // The import opened nothing from the pixels this attempt decoded: they are given back, once per canvas. This never throws
      // (a canvas that will not release is reported by the lane and is not taken for freed), so the intent and the custody
      // below are always given back.
      // Never once something was published from them, whatever the importer then answered.
      if (decoded && !published && importOutcome === 'refused') discardUnpublished(decoded);
      // Declined, cancelled or failed after an edit: that edit's autosave must not take the slot of the copy the user
      // asked to recover, so hold the copy and offer it again.
      if (refreshedOffer) {
        // The newer copy was never in view, so nothing may write over it until the user has answered for it.
        holdUnseenCopy();
        setAutosaveMetadata(refreshedOffer);
      } else if (offeredIsGone) {
        // Nothing is stored for the hold to protect. The offer goes, and so does what this tab thought it had stored, so
        // work held back meanwhile is written without waiting for another edit.
        autosaveGenerationRef.current += 1;
        storedVersionRef.current = null;
        lastSavedVersionRef.current = null;
        setAutosaveMetadata(null);
        setRecoveryHold(false);
        setCopyGone(true);
      } else if (copyUnopened && offerTakenDownRef.current && mayUseSlot(grant)) {
        // Not for a grant that has ended (the provider was torn down, or its effects were replayed under a new grant): the
        // slot is read again by whoever holds it now, which offers a found copy under the hold (see the start-up read).
        setRecoveryHold(true);
        setAutosaveMetadata(autosaveMetadata);
      }
      // Published, also when the import then failed: the save effect decides whose the copy is and ends the recovery. Until
      // then nothing may write or clear the slot. With nothing left to decide, the effect still runs and re-arms autosave.
      if (published) setFinishedImport(published);
      if (!pendingImportRef.current) recoveringRef.current = false;
      setRecovering(false);
      // Past this point a published copy is guarded by `recoveringRef` until the save effect has decided whose it is.
      releaseIntent();
      // The import has settled: its conversions are drained and what it made is adopted or closed.
      giveBackCustody();
    }
  }, [autosaveMetadata, beginOpen, holdUnseenCopy, isWorkspaceShell, mayUseSlot, reserveOpen, setRecoveryHold]);

  const dismissAutosave = useCallback(async () => {
    // Deleting mid-recovery could destroy the only copy if that recovery is then declined or fails.
    if (!autosaveMetadata || recoveringRef.current || recoveryIntentRef.current) return;
    const offered = autosaveMetadata;
    const intent = {};
    recoveryIntentRef.current = intent;
    setDismissing(true);
    setDismissError(null);
    try {
      // Delete only the copy the prompt offered, and decide that in the very transaction that deletes it: a read followed by
      // a separate clear leaves a window in which another tab's newer checkpoint lands and is then deleted under the offered
      // copy's identity. If a newer copy has replaced it, the offered copy is already gone and the newer one is not the
      // user's to lose by this click. A failed or aborted delete leaves the slot as it was.
      let newerCopy: AutosaveMetadata | null = null;
      await enqueueOwnedStorageOperation(async () => {
        // `clearAutosaveIfCurrent` reports failures instead of rejecting; a rejection anyway is a failure too.
        const result = await clearAutosaveIfCurrent(({ metadata }) => sameAutosaveCopy(metadata, offered)).catch(
          (cause: unknown) => ({ status: 'error' as const, cause })
        );
        if (result.status === 'error') throw result.cause;
        if (result.status === 'other-copy') {
          newerCopy = result.current;
          return;
        }
        // Deleted, or already gone: nothing of the offered copy is stored, so what this tab thought it had stored is stale.
        autosaveGenerationRef.current += 1;
        storedVersionRef.current = null;
      });
      setAutosaveMetadata(newerCopy);
      // The offered copy is gone, so the hold is lifted. A newer one written elsewhere was never in view: nothing may write
      // over it until the user has answered for it.
      if (newerCopy === null) setRecoveryHold(false);
      else holdUnseenCopy();
    } catch (error) {
      // Refused because this provider's grant has ended: nothing was deleted, and nobody is left to tell.
      if (error instanceof SlotNotOwnedError) return;
      console.error('AutoSave: Failed to dismiss recovery copy', error);
      setDismissError('Could not clear the recovery copy. Please try again.');
    } finally {
      if (recoveryIntentRef.current === intent) recoveryIntentRef.current = null;
      setDismissing(false);
    }
  }, [autosaveMetadata, enqueueOwnedStorageOperation, holdUnseenCopy, setRecoveryHold]);

  const value = useMemo<AutoSaveContextType>(
    () => ({
      isAutosaveAvailable: isAutosaveAvailable(),
      isCheckingAutosave,
      pendingAutosave,
      autosaveMetadata,
      recoverFromAutosave,
      dismissAutosave,
    }),
    [isCheckingAutosave, pendingAutosave, autosaveMetadata, recoverFromAutosave, dismissAutosave]
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  return (
    <AutoSaveContext.Provider value={value}>
      {children}
      {/* On a phone the bottom holds the tools and their options, and the top strip the command messages: the note goes
          below those, over the picture. It also stacks under the options sheet (z-40), which on a short screen reaches up
          to it. While it holds keyboard focus it comes to the front, so focus is never behind the sheet (PEWORK-1775). */}
      {slotNotice &&
        (dismissedNotice === slotNotice ? (
          <button
            type="button"
            data-testid="autosave-slot-indicator"
            data-own-enter
            ref={takeNoticeFocus}
            aria-label={`Autosave ${slotNotice === 'unresolved' ? 'paused' : 'off'} in this tab. Show why`}
            onClick={(event) => {
              focusNoticeControl.current = event.detail === 0;
              setDismissedNotice(null);
            }}
            className="fixed top-28 left-1/2 z-[39] focus-visible:z-[1040] md:z-[1040] -translate-x-1/2 whitespace-nowrap rounded-full border border-gray-300 bg-white px-3 py-1 text-xs text-gray-800 shadow md:bottom-10 md:top-auto dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
          >
            Autosave {slotNotice === 'unresolved' ? 'paused' : 'off'}
          </button>
        ) : (
          <div className="pointer-events-none fixed top-28 left-1/2 z-[39] has-[:focus-visible]:z-[1040] md:z-[1040] flex w-[min(24rem,calc(100vw-1.5rem))] -translate-x-1/2 items-start gap-2 rounded border border-gray-300 bg-white py-2 pl-3 pr-1 text-sm text-gray-800 shadow md:bottom-10 md:top-auto dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100">
            <span role="status" data-testid="autosave-slot-notice" className="pointer-events-none">
              {
                {
                  waiting: SLOT_WAITING_NOTICE,
                  unsupported: SLOT_UNSUPPORTED_NOTICE,
                  unresolved: RECOVERY_UNRESOLVED_NOTICE,
                }[slotNotice]
              }
            </span>
            {/* The one part of the note that takes a click: the rest lets it through to the editor. */}
            <button
              type="button"
              aria-label="Dismiss autosave notice"
              data-own-enter
              ref={takeNoticeFocus}
              onClick={(event) => {
                focusNoticeControl.current = event.detail === 0;
                setDismissedNotice(slotNotice);
              }}
              className="pointer-events-auto flex h-11 w-11 shrink-0 items-center justify-center rounded text-xl leading-none hover:bg-gray-100 md:h-8 md:w-8 dark:hover:bg-gray-700"
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        ))}
      {copyGone && (
        <div className="pointer-events-none fixed top-28 left-1/2 z-[39] has-[:focus-visible]:z-[1040] md:z-[1040] flex w-[min(24rem,calc(100vw-1.5rem))] -translate-x-1/2 items-start gap-2 rounded border border-gray-300 bg-white py-2 pl-3 pr-1 text-sm text-gray-800 shadow md:bottom-10 md:top-auto dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100">
          <span role="status" data-testid="autosave-copy-gone-notice" className="pointer-events-none">
            {COPY_GONE_NOTICE}
          </span>
          <button
            type="button"
            aria-label="Dismiss recovery notice"
            data-own-enter
            onClick={() => setCopyGone(false)}
            className="pointer-events-auto flex h-11 w-11 shrink-0 items-center justify-center rounded text-xl leading-none hover:bg-gray-100 md:h-8 md:w-8 dark:hover:bg-gray-700"
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      )}
      {autosaveMetadata && !askingDiscard && (
        <AutoSaveRecoveryBanner
          metadata={autosaveMetadata}
          recovering={recovering}
          busy={recovering || dismissing}
          dismissError={dismissError}
          savingPaused={hasUnsavedWork && !finishedImport}
          onRecover={recoverFromAutosave}
          onDismiss={dismissAutosave}
        />
      )}
    </AutoSaveContext.Provider>
  );
};

export const useAutoSave = (): AutoSaveContextType => {
  const ctx = useContext(AutoSaveContext);
  if (!ctx) throw new Error('useAutoSave must be used within AutoSaveProvider');
  return ctx;
};
