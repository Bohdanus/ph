import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import ConfirmDialog from '../components/ConfirmDialog/ConfirmDialog.tsx';
import { useStore } from './StoreContext.tsx';
import { documentGestureEnd, isDocumentGestureOpen } from '../hooks/document-gesture.ts';
import {
  hasDiscardableWork,
  workspaceHasDiscardableWork,
  type WorkspaceDirtinessSnapshot,
} from '../util/document-dirty.ts';
import { hasPendingText } from '../util/typeGuards.ts';

/**
 * Which replacement the user is about to perform. The prompt's copy is the message the
 * six native `window.confirm()` calls already used, moved here verbatim: the decision
 * being asked of the user has not changed, only the widget it is asked with.
 */
export type DiscardReason = 'new-document' | 'open-document';

interface DiscardPrompt {
  title: string;
  message: string;
  confirmLabel: string;
}

const DISCARD_PROMPTS: Record<DiscardReason, DiscardPrompt> = {
  'new-document': {
    title: 'New Image',
    message: 'Discard unsaved changes and start a new image?',
    confirmLabel: 'Discard',
  },
  'open-document': {
    title: 'Open Image',
    message: 'Discard unsaved changes and open another file?',
    confirmLabel: 'Discard',
  },
};

/**
 * A yes that covers only the content it was given for (PEWORK-601). For a route that does async work between the answer
 * and the replacement: check `isCurrent` at the point of no return, and `renew` until it holds.
 */
export interface ReplacementApproval {
  /**
   * Synchronous: no gesture is open and the content is still what the user was asked about. An append, undo, redo,
   * history toggle, pending text or live preview changes it.
   */
  isCurrent: () => boolean;
  /**
   * Waits out an open gesture, or else asks again about the content as it is now (a prompt only when dirty). `false`
   * refuses the replacement; after `true`, check `isCurrent` again.
   */
  renew: () => Promise<boolean>;
}

export interface UnsavedChangesContextType {
  /**
   * Whether replacing the document right now would destroy work. A FUNCTION, not a value:
   * two of the three inputs are refs that change without a render, so a boolean captured
   * at render would be stale for exactly the cases — a live tool drag, a half-pulled
   * slider — that it exists to catch.
   */
  isDocumentDirty: () => boolean;
  /**
   * Resolves `true` when it is safe to replace the document, `false` when the user
   * declined or no photo is active beside parked ones. Resolves `true` immediately when there is nothing to lose (judged from
   * the live document, not the render the caller came from) and no other question is open, so a caller needs no dirty check
   * of its own and cannot forget the "no document" case. While a question is open a second caller is declined, clean or not.
   */
  confirmDiscard: (reason: DiscardReason) => Promise<boolean>;
  /** `confirmDiscard` for a replacement that happens later: `null` when declined. */
  requestReplacement: (reason: DiscardReason) => Promise<ReplacementApproval | null>;
}

const UnsavedChangesContext = createContext<UnsavedChangesContextType | undefined>(undefined);

/**
 * Owns the app's one definition of "this document has work in it" and the two places it
 * is acted on: the unload guard, and the prompt in front of a document replacement.
 *
 * It exists because both answers were previously assembled at each call site. Five call
 * sites across three components each spelled out
 * `hasUnsavedChanges || hasPendingText(currentArgs.current)`, which is a predicate that has
 * to be extended in five places the next time an editor gains a way to hold work — and,
 * having been missed once already, a way it still does: a live tool transaction.
 */
/**
 * Optional source of the multi-photo workspace (PEWORK-622). Without one, the provider behaves as a
 * single-document app. Read at call time, so a photo parked or closed without a render is still seen
 * by the one unload listener.
 */
export interface UnsavedChangesWorkspaceSource {
  getSnapshot: () => WorkspaceDirtinessSnapshot;
}

export const UnsavedChangesProvider = ({
  children,
  workspace,
}: PropsWithChildren<{ workspace?: UnsavedChangesWorkspaceSource }>) => {
  const [{ currentArgs, getCurrentState, isWorkspaceShell, previewLayers }] = useStore();
  const [prompt, setPrompt] = useState<DiscardReason | null>(null);
  const resolverRef = useRef<((answer: boolean) => void) | null>(null);
  // Counts the times the user was asked again about changed content and kept it. A yes given before one of those no
  // longer covers its replacement: it is asked again (PEWORK-1504).
  const keptRef = useRef(0);

  // Every input is read HERE, at the moment of asking, and not captured into the callback's dependency list. A tool
  // mid-drag writes `previewLayers` and `currentArgs` without dispatching anything, so nothing re-renders and a captured
  // value would still read empty for the whole gesture. The two store booleans come from the store's current state for the
  // same reason: a callback handed out at an earlier render (a menu handler that awaited a dialog) is asked after an
  // accepted edit that its render has not seen yet, and a clean answer there is a prompt that never happens (PEWORK-1650).
  const readLive = useCallback(
    (state = getCurrentState()) => {
      const { hasImage, hasUnsavedChanges } = state;
      return {
        hasImage,
        hasUnsavedChanges,
        currentArgs: currentArgs.current,
        pendingPreviewCount: Object.keys(previewLayers.current).length,
      };
    },
    [currentArgs, getCurrentState, previewLayers]
  );

  // Replacement prompts (File > New / Open) stay about the LIVE photo only, with or without a workspace:
  // parked-photo handling is a separate workspace concern.
  const isDocumentDirty = useCallback(() => hasDiscardableWork(readLive()), [readLive]);

  // Leaving the page loses every photo, so only this guard also reads the workspace, at call time.
  const isUnloadDirty = useCallback(() => {
    // One snapshot: the flags and the id they belong to are the same moment's, so a switch cannot fall between them.
    const state = getCurrentState();
    return workspaceHasDiscardableWork({
      live: readLive(state),
      liveDocumentId: state.documentId,
      workspace: workspace?.getSnapshot() ?? null,
    });
  }, [getCurrentState, readLive, workspace]);

  // Tab close, reload, back/forward, and following a link away. The browser supplies the
  // dialog and its own copy — the text is not ours to choose and Chrome, Safari and
  // Firefox each word it differently — so the only thing this handler can do is decide
  // whether to set `returnValue` at all, which is what makes the prompt appear.
  //
  // The handler reads the live document when the event fires (`isUnloadDirty` takes one store snapshot), so a store that
  // changed without re-rendering this provider is not read as clean. The listener is registered again only when that reader
  // changes identity, which it does not on an ordinary render: the store's accessor and the workspace registry are stable.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isUnloadDirty()) return;
      event.preventDefault();
      // The empty string, not a message: it is a legacy no-op flag that every engine
      // still requires, and any text a browser does show is its own, not this string's.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isUnloadDirty]);

  // Answering in one place, and answering exactly once: the resolver is nulled as it is
  // called, so a backdrop click that also lands on the panel's own teardown cannot
  // resolve the promise a second time.
  const answer = useCallback(
    (value: boolean) => {
      setPrompt(null);
      const resolve = resolverRef.current;
      resolverRef.current = null;
      // A yes given after the photo was parked allows nothing (PEWORK-581).
      resolve?.(value && !isWorkspaceShell());
    },
    [isWorkspaceShell]
  );

  // A provider that goes away with the question still open declines it, instead of leaving the caller's
  // promise pending for good. `false` is the safe answer: the caller's positive continuation (replace the
  // document) must never run because the prompt disappeared. The resolver is nulled first so the answer
  // is delivered exactly once, and no state is set here (the component is being torn down). A StrictMode
  // dev remount runs this cleanup with no question open, where it does nothing.
  useEffect(
    () => () => {
      const waiting = resolverRef.current;
      resolverRef.current = null;
      waiting?.(false);
    },
    []
  );

  const ask = useCallback(
    (reason: DiscardReason, isDirty: () => boolean) => {
      // PEWORK-581: in the workspace shell no replacement is safe, although nothing there is dirty.
      if (isWorkspaceShell()) return Promise.resolve(false);
      // One question at a time. A second caller arriving while the prompt is up is NOT a
      // second question — it is the same one, asked by a surface that has already closed
      // itself behind the first (the File menu and the mobile drawer both do), and
      // overwriting the resolver would strand the first caller on a promise nothing can
      // ever settle, which hangs its handler forever. It is declined instead: the pending
      // prompt already carries the decision, and the action it gates is the same one. That
      // holds for a document that reads clean as well: a yes to a clean second command would
      // go ahead while the first one's question is still open (PEWORK-1650).
      if (resolverRef.current) return Promise.resolve(false);
      if (!isDirty()) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        resolverRef.current = resolve;
        setPrompt(reason);
      });
    },
    [isWorkspaceShell]
  );

  const confirmDiscard = useCallback((reason: DiscardReason) => ask(reason, isDocumentDirty), [ask, isDocumentDirty]);

  const requestReplacement = useCallback(
    async (reason: DiscardReason): Promise<ReplacementApproval | null> => {
      const readContent = (): readonly unknown[] => {
        const { documentId: id, documentRevision, history, historyIndex } = getCurrentState();
        const args = currentArgs.current;
        return [
          id,
          documentRevision,
          history,
          historyIndex,
          hasPendingText(args) ? JSON.stringify(args) : '',
          ...Object.values(previewLayers.current),
        ];
      };
      let approved: readonly unknown[] = [];
      let keptAtApproval = 0;
      const isCurrent = () => {
        if (isDocumentGestureOpen() || keptRef.current !== keptAtApproval) return false;
        const content = readContent();
        return content.length === approved.length && content.every((part, index) => part === approved[index]);
      };
      const approve = async (isDirty: () => boolean) => {
        const asked = readContent();
        if (!(await ask(reason, isDirty))) return false;
        approved = asked;
        keptAtApproval = keptRef.current;
        return true;
      };
      if (!(await approve(isDocumentDirty))) return null;
      const renew = async () => {
        // A stroke's points exist only in its tool area until it ends, so there is nothing to ask about before that.
        if (!isDocumentGestureOpen()) {
          // A refusal the user was not asked for (another question already up) keeps nothing they decided to keep.
          const canAsk = !resolverRef.current && !isWorkspaceShell();
          const yes = await approve(isDocumentDirty);
          if (!yes && canAsk) keptRef.current += 1;
          return yes;
        }
        await documentGestureEnd();
        return true;
      };
      return { isCurrent, renew };
    },
    [ask, currentArgs, getCurrentState, isDocumentDirty, isWorkspaceShell, previewLayers]
  );

  const value = useMemo(
    () => ({ isDocumentDirty, confirmDiscard, requestReplacement }),
    [isDocumentDirty, confirmDiscard, requestReplacement]
  );

  return (
    <UnsavedChangesContext.Provider value={value}>
      {children}
      {prompt && (
        <ConfirmDialog {...DISCARD_PROMPTS[prompt]} onConfirm={() => answer(true)} onCancel={() => answer(false)} />
      )}
    </UnsavedChangesContext.Provider>
  );
};

export const useUnsavedChanges = (): UnsavedChangesContextType => {
  const ctx = useContext(UnsavedChangesContext);
  if (!ctx) {
    throw new Error('useUnsavedChanges must be used within an UnsavedChangesProvider');
  }
  return ctx;
};
