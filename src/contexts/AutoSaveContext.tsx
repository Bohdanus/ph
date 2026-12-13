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
import { useLayers } from './useLayer.ts';
import { useCurrentTool } from './useCurrentTool.tsx';
import { documentImportRevision, useApp } from '../hooks/useApp.ts';
import { savePsd, loadPsd } from './psd-utils.ts';
import { psdBackgroundMarker } from './psd-background.ts';
import { loadAutosave, saveAutosave, clearAutosave, isAutosaveAvailable } from './autosave-storage.ts';
import type { AutosaveMetadata } from './autosave-storage.ts';
import { textLayerEditTarget } from './text-layer-edit.ts';
import AutoSaveRecoveryBanner from '../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx';
import { isTextToolArgs } from '../util/typeGuards.ts';
import type { TextToolArgs } from '../tools/text.ts';

const AUTOSAVE_DEBOUNCE_MS = 1000;
const AUTOSAVE_MIN_INTERVAL_MS = 10_000;
// Backoff for retrying a failed startup read of the stored slot (PEWORK-66): doubles from the base up
// to the cap, for as long as the provider is mounted.
const STARTUP_READ_RETRY_BASE_MS = 500;
const STARTUP_READ_RETRY_MAX_MS = 30_000;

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
      documentId,
      documentRevision,
      branchRevision = 0,
      historyIndex,
      toolName,
      color,
      backgroundColor,
      layers,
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
    documentId,
    documentRevision,
    branchRevision,
    historyIndex,
    toolName,
    color,
    backgroundColor,
    layers,
  });

  const { getLayersForAutosave } = useLayers();
  const getLayersForAutosaveRef = useRef(getLayersForAutosave);

  const { setImageFromUpload } = useApp();
  const setImageFromUploadRef = useRef(setImageFromUpload);
  const { confirmDiscard } = useUnsavedChanges();
  const confirmDiscardRef = useRef(confirmDiscard);

  const [autosaveMetadata, setAutosaveMetadata] = useState<AutosaveMetadata | null>(null);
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
  const [pendingAutosave, setPendingAutosave] = useState(false);
  const [recovering, setRecovering] = useState(false);
  // The discard question is its own modal; two open focus-trapping dialogs pull focus from each other
  // without end, so the offer steps aside while it is asked and returns if the answer is no.
  const [askingDiscard, setAskingDiscard] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSavedVersionRef = useRef<string | null>(null);
  const storedVersionRef = useRef<string | null>(null);
  const lastSaveTimeRef = useRef(0);
  const savingRef = useRef(false);
  const saveAgainRef = useRef(false);
  const recoveringRef = useRef(false);
  const prevHadUnsavedWorkRef = useRef(hasUnsavedWork);
  const prevDocumentIdRef = useRef(documentId);
  const performAutosaveRef = useRef<(() => void) | null>(null);
  const storageOperationsRef = useRef<Promise<void>>(Promise.resolve());
  const autosaveGenerationRef = useRef(0);

  const enqueueStorageOperation = useCallback((operation: () => Promise<void>) => {
    const queuedOperation = storageOperationsRef.current.then(operation, operation);
    storageOperationsRef.current = queuedOperation.then(
      () => undefined,
      () => undefined
    );
    return queuedOperation;
  }, []);

  const clearStoredAutosave = useCallback(() => {
    autosaveGenerationRef.current += 1;
    storedVersionRef.current = null;
    return enqueueStorageOperation(async () => {
      await clearAutosave();
      storedVersionRef.current = null;
    });
  }, [enqueueStorageOperation]);

  useLayoutEffect(() => {
    storeRef.current = {
      hasImage,
      hasUnsavedChanges,
      fileName,
      totalSize,
      documentFrame,
      documentId,
      documentRevision,
      branchRevision,
      historyIndex,
      toolName,
      color,
      backgroundColor,
      layers,
    };
    getLayersForAutosaveRef.current = getLayersForAutosave;
    setImageFromUploadRef.current = setImageFromUpload;
    confirmDiscardRef.current = confirmDiscard;
  }, [
    hasImage,
    hasUnsavedChanges,
    fileName,
    totalSize,
    documentFrame,
    documentId,
    documentRevision,
    branchRevision,
    historyIndex,
    toolName,
    color,
    backgroundColor,
    layers,
    getLayersForAutosave,
    setImageFromUpload,
    confirmDiscard,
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
    const check = () => {
      loadAutosave().then(
        (record) => {
          if (cancelled) return;
          setIsCheckingAutosave(false);
          if (record) {
            // A found copy keeps the hold until the save effect has decided it (see `decideHoldRef`).
            decideHoldRef.current = true;
            setAutosaveMetadata(record.metadata);
          } else {
            setRecoveryHold(false);
          }
        },
        (error) => {
          if (cancelled) return;
          if (failures === 0) console.error('AutoSave: Failed to check for existing autosave', error);
          setIsCheckingAutosave(false);
          const delay = Math.min(STARTUP_READ_RETRY_BASE_MS * 2 ** failures, STARTUP_READ_RETRY_MAX_MS);
          failures += 1;
          retryTimer = setTimeout(check, delay);
        }
      );
    };
    check();
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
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

  useEffect(() => {
    // The offer of a found copy is in this commit: without unsaved work here, the user sees the offer
    // before any work begins, so the ordinary rule applies (editing on replaces the copy).
    // Only the ref is lifted: this same run then proceeds unheld, so no re-render is needed, and the
    // `recoveryHold` state (which exists only to re-run this effect) may stay stale-true harmlessly.
    if (decideHoldRef.current && autosaveMetadata) {
      decideHoldRef.current = false;
      if (!hasUnsavedWork) recoveryHoldRef.current = false;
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
        const documentChanged = prevDocumentIdRef.current !== documentId;
        // During the recovery hold the slot holds a copy the user has not been able to act on (it may
        // not even have been offered yet): neither a Save, a Text Cancel nor a document switch may
        // delete it. This session never wrote the slot during the hold, so there is nothing of its own
        // to retire.
        if (!recoveryHoldRef.current && (wasDirty || documentChanged)) {
          void clearStoredAutosave().catch((error) => {
            console.error('AutoSave: Failed to clear stored autosave', error);
          });
          setAutosaveMetadata(null);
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
        setAutosaveMetadata(null);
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
    recoveryHold,
  ]);

  const performAutosave = useCallback(() => {
    if (recoveringRef.current || recoveryHoldRef.current) return;
    if (!hasUnsavedWorkRef.current) {
      setPendingAutosave(false);
      return;
    }
    if (dirtyKeyRef.current === storedVersionRef.current) {
      setPendingAutosave(false);
      return;
    }
    if (savingRef.current) {
      saveAgainRef.current = true;
      return;
    }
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

    void Promise.resolve()
      .then(() => savePsd(autosaveLayers, currentStore.totalSize, currentStore.documentFrame))
      .then(async (buffer) => {
        if (
          generation !== autosaveGenerationRef.current ||
          currentDirtyKey !== dirtyKeyRef.current ||
          !hasUnsavedWorkRef.current
        ) {
          return;
        }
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
        await enqueueStorageOperation(async () => {
          if (
            generation !== autosaveGenerationRef.current ||
            currentDirtyKey !== dirtyKeyRef.current ||
            !hasUnsavedWorkRef.current
          ) {
            return;
          }
          await saveAutosave({ metadata, buffer });
          if (generation === autosaveGenerationRef.current) {
            storedVersionRef.current = currentDirtyKey;
          }
          writeSucceeded = true;
        });
        if (
          generation === autosaveGenerationRef.current &&
          currentDirtyKey === dirtyKeyRef.current &&
          hasUnsavedWorkRef.current
        ) {
          lastSaveTimeRef.current = Date.now();
          lastSavedVersionRef.current = currentDirtyKey;
        }
      })
      .catch((error) => {
        console.error('AutoSave: Failed to serialize or store document', error);
      })
      .finally(() => {
        savingRef.current = false;
        setPendingAutosave(false);
        const shouldSaveAgain = saveAgainRef.current;
        saveAgainRef.current = false;
        if (
          hasUnsavedWorkRef.current &&
          dirtyKeyRef.current !== storedVersionRef.current &&
          (shouldSaveAgain || writeSucceeded)
        ) {
          performAutosaveRef.current?.();
        }
      });
  }, [enqueueStorageOperation]);

  useEffect(() => {
    performAutosaveRef.current = performAutosave;
  }, [performAutosave]);

  const recoverFromAutosave = useCallback(async () => {
    if (!autosaveMetadata || recoveringRef.current) return;
    // Under the recovery hold the current document's unsaved work was never autosaved, so replacing
    // it silently would lose it: ask exactly as opening any other document does.
    setAskingDiscard(true);
    let discard: boolean;
    try {
      discard = await confirmDiscardRef.current('open-document');
    } finally {
      setAskingDiscard(false);
    }
    if (!discard || recoveringRef.current) return;

    // Any document replacement the user starts after this point wins over this recovery.
    const startedAtRevision = documentImportRevision();
    setDismissError(null);
    setRecovering(true);
    recoveringRef.current = true;
    try {
      const record = await loadAutosave();
      if (!record) return;

      const {
        size,
        layers: psdLayers,
        warnings,
      } = await loadPsd(record.buffer, {
        background: record.metadata.background,
      });
      // The recovered document is still unsaved work, so the stored copy is kept: it is the only
      // durable copy until a newer autosave of this document commits over it, or the user saves
      // or explicitly dismisses. Clearing it here lost the work on the next reload.
      const opened = await setImageFromUploadRef.current(
        { fileName: record.metadata.fileName, document: { size, layers: psdLayers, warnings } },
        { hasUnsavedChanges: true, startedAtRevision }
      );
      // A declined import warning or a newer open replaced nothing: keep the prompt and the copy.
      if (opened) {
        setAutosaveMetadata(null);
        setRecoveryHold(false);
      }
    } catch (error) {
      console.error('AutoSave: Failed to recover document', error);
    } finally {
      recoveringRef.current = false;
      setRecovering(false);
    }
  }, [autosaveMetadata, setRecoveryHold]);

  const dismissAutosave = useCallback(async () => {
    // Deleting mid-recovery could destroy the only copy if that recovery is then declined or fails.
    if (!autosaveMetadata || recoveringRef.current) return;
    const offered = autosaveMetadata;
    setDismissError(null);
    try {
      // Delete only the copy the prompt offered. If a newer copy has replaced it since, the
      // offered copy is already gone and the newer one is not the user's to lose by this click.
      let newerCopy: AutosaveMetadata | null = null;
      await enqueueStorageOperation(async () => {
        const record = await loadAutosave();
        if (record && !sameAutosaveCopy(record.metadata, offered)) {
          newerCopy = record.metadata;
          return;
        }
        autosaveGenerationRef.current += 1;
        storedVersionRef.current = null;
        if (record) await clearAutosave();
      });
      setAutosaveMetadata(newerCopy);
      // The offered copy is gone; a newer one (written elsewhere) keeps the hold as it was.
      if (newerCopy === null) setRecoveryHold(false);
    } catch (error) {
      console.error('AutoSave: Failed to dismiss recovery copy', error);
      setDismissError('Could not clear the recovery copy. Please try again.');
    }
  }, [autosaveMetadata, enqueueStorageOperation, setRecoveryHold]);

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
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  return (
    <AutoSaveContext.Provider value={value}>
      {children}
      {autosaveMetadata && !askingDiscard && (
        <AutoSaveRecoveryBanner
          metadata={autosaveMetadata}
          recovering={recovering}
          dismissError={dismissError}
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
