/**
 * PEWORK-1075: the narrow bridge that lets the Save dialog read the mounted editor's LIVE store.
 *
 * WHY. `EditorApp` mounts `FileProvider` OUTSIDE `StoreProvider` (the file DOM is persistent shell state), so the
 * `useOptionalStore()` inside `FileProvider` is always null in the real app. The Save dialog's freshness guard and its
 * current-presentation rebind read that store, so in production they were inert: an edit or a replaced document while the
 * dialog was open was exported from the staged records without a check.
 *
 * WHAT IT CARRIES. Only a reader of the store's latest state (`getCurrentState()`), registered by a component rendered
 * INSIDE `StoreProvider`. `FileProvider` uses it for the freshness check and the current presentation records only;
 * the refusal rules and the Save settlement are unchanged. It deliberately does NOT reorder the providers and does NOT feed durable export selection:
 * `FileProvider` keeps selecting the durable route only from an ANCESTOR store, exactly as before, so the durable
 * compositor stays unreachable from the real app (PEWORK-269 has not authorised shipping it) and the legacy route stays
 * the default.
 */
import { createContext, useContext, useLayoutEffect, useRef } from 'react';

import { useStore, type StoreData } from './StoreContext.tsx';

/** Reads the store's latest state, synchronously, at the moment it is called. */
export type LiveStoreReader = () => StoreData;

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
    return connect(() => {
      const observed = storeRef.current;
      return observed.getCurrentState?.() ?? observed;
    });
  }, [connect]);
  return null;
}
