/**
 * PEWORK-1075: the narrow bridge that lets the Save dialog read the mounted editor's LIVE store.
 *
 * WHY. `EditorApp` mounts `FileProvider` OUTSIDE `StoreProvider` (the file DOM is persistent shell state), so the
 * `useOptionalStore()` inside `FileProvider` is always null in the real app. The Save dialog's freshness guard and its
 * current-presentation rebind read that store, so in production they were inert: an edit or a replaced document while the
 * dialog was open was exported from the staged records without a check.
 *
 * WHAT IT CARRIES. Only a reader of the store's latest state (`getCurrentState()`) and the workspace shell question,
 * registered by a component rendered INSIDE `StoreProvider`. `FileProvider` uses the state for the freshness check and
 * the current presentation records only;
 * the refusal rules and the Save settlement are unchanged. It deliberately does NOT reorder the providers and does NOT feed durable export selection:
 * `FileProvider` keeps selecting the durable route only from an ANCESTOR store, exactly as before, so the durable
 * compositor stays unreachable from the real app (PEWORK-269 has not authorised shipping it) and the legacy route stays
 * the default.
 */
import { createContext, useContext, useLayoutEffect, useRef } from 'react';

import { useStore, type StoreData } from './StoreContext.tsx';

/**
 * Reads the store's latest state, synchronously, at the moment it is called. While that state is a History navigation
 * whose pixels are not accepted yet, its `documentRevision` is `UNACCEPTED_DOCUMENT_REVISION`.
 */
export type LiveStoreReader = {
  (): StoreData;
  /**
   * PEWORK-581: the store's `isWorkspaceShell`, which the file dialogs ask before showing a picker or decoding a file.
   * Carried on the reader because the state it returns cannot answer it.
   */
  isWorkspaceShell?: () => boolean;
};

/**
 * PEWORK-1420: `useHistory` moves the store's cursor and layers before the navigation is painted and accepted, and may
 * roll them back. Such a state must not be exported, and its cursor and revisions can equal those of an accepted one.
 * NaN equals no revision, itself included, so the dialog's freshness check refuses the export (with its usual "close
 * and reopen" message) whether the dialog was opened on the unaccepted state or the navigation started later.
 */
const UNACCEPTED_DOCUMENT_REVISION = Number.NaN;

/** Registers a reader; returns the matching unregister. */
export type ConnectLiveStore = (reader: LiveStoreReader) => () => void;

/** Provided by `FileProvider`; null outside one (the bridge then does nothing). */
export const SaveDialogLiveStoreContext = createContext<ConnectLiveStore | null>(null);

/**
 * Render once, directly inside `StoreProvider` and below `FileProvider`. Renders nothing; registers the live-store reader
 * for as long as it is mounted.
 */
export function SaveDialogLiveStoreBridge(): null {
  const [store] = useStore();
  const connect = useContext(SaveDialogLiveStoreContext);
  const storeRef = useRef(store);
  useLayoutEffect(() => {
    storeRef.current = store;
  });
  useLayoutEffect(() => {
    if (!connect) return undefined;
    const reader: LiveStoreReader = () => {
      const observed = storeRef.current;
      const current = observed.getCurrentState?.() ?? observed;
      // Asked of the provider's own value: the state `getCurrentState()` returns carries only a default that says false.
      return observed.hasPendingHistoryReplayPresentation?.(current.documentId, current.documentRevision)
        ? { ...current, documentRevision: UNACCEPTED_DOCUMENT_REVISION }
        : current;
    };
    reader.isWorkspaceShell = () => storeRef.current.isWorkspaceShell();
    return connect(reader);
  }, [connect]);
  return null;
}
