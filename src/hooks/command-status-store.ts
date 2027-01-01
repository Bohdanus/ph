import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { RasterCommandRefusal, RasterCommandResult } from './raster-command-refusal.ts';

/**
 * The last refusal of a command that has no panel of its own, shown in the footer.
 *
 * `Image ▸ Adjustments ▸ Invert` applies on click and on `mod+I`; there is no dialog to carry its
 * reason. The menu item names the reason when it is known before the click, but the shortcut has
 * nothing to point at, and before this store the app had no surface for a transient message at all.
 * The footer is the one app-level strip already on screen, so the reason is published here and
 * rendered there.
 *
 * It is a module store rather than app-store state, for the reason `ruler-measurement-store.ts`
 * gives: a refusal is not part of the document. It records the `scope` it was reported in and the
 * footer shows it only while the document, its history position and the active layer are unchanged,
 * so a reason about one layer never lingers next to another, and any edit that might have resolved
 * it (unlocking, a tool switch that commits a preview) retires it. The Background is not a reason:
 * Invert edits it in place.
 */
export type CommandStatus = Readonly<{ refusal: RasterCommandRefusal; scope: string; append?: true }>;

export type CommandStatusScopeInput = Readonly<{
  documentId: string;
  documentRevision: number;
  branchRevision?: number;
  historyIndex: number;
  activeLayerId: string | null;
}>;

/** The identity a reason is valid for: the document, its history position and the active layer. */
export const commandStatusScope = ({
  documentId,
  documentRevision,
  branchRevision,
  historyIndex,
  activeLayerId,
}: CommandStatusScopeInput): string =>
  JSON.stringify([documentId, documentRevision, branchRevision ?? 0, historyIndex, activeLayerId]);

let current: CommandStatus | null = null;
let listeners: readonly (() => void)[] = [];
let pendingCompletion: symbol | null = null;

/**
 * Every listener hears the change, and none can fail the command that made it. A listener that throws is reported and
 * the rest still run: the commands that report a refusal or retire one do so in the middle of work that holds memory
 * and a raster, and an observer's fault must not decide whether that work completes (PEWORK-1540).
 */
const emit = () => {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      try {
        console.error('A command status listener failed', error);
      } catch {
        // A diagnostic sink that fails as well cannot be reported to anything, and must not stop the listeners after it.
      }
    }
  }
};

/**
 * The scope the footer has committed, when it is mounted. A refusal reported for any other scope is already stale:
 * the command awaited its commit while the user moved on, so storing it would only show it later, when the scope
 * comes back, for a command that did not just run (PEWORK-606). Null (no footer yet) keeps every report.
 */
let committedScope: string | null = null;

export const setCommittedCommandScope = (scope: string | null): void => {
  if (scope !== committedScope) pendingCompletion = null;
  committedScope = scope;
};

export const reportCommandRefusal = (refusal: RasterCommandRefusal, scope: string): void => {
  if (committedScope !== null && scope !== committedScope) return;
  pendingCompletion = null;
  current = Object.freeze({ refusal, scope });
  emit();
};

export const clearCommandStatus = (): void => {
  pendingCompletion = null;
  if (current === null) return;
  current = null;
  emit();
};

/** Capture who may report a result before starting the command. A new invocation, scope or status supersedes it. */
export const beginCommandStatus = (scope: string): ((result: RasterCommandResult) => void) => {
  if (committedScope !== null && scope !== committedScope) return () => {};
  const invocation = Symbol();
  pendingCompletion = invocation;
  return (result) => {
    if (pendingCompletion !== invocation) return;
    pendingCompletion = null;
    if (!result.ok) reportCommandRefusal(result.refusal, scope);
    else if (current?.scope === scope) clearCommandStatus();
  };
};

/**
 * A layer append refused as it was asked (PEWORK-1443). Its scope is the live state, which the footer may not have
 * committed yet, so it is never dropped as stale.
 */
export const reportAppendRefusal = (refusal: RasterCommandRefusal, scope: string): void => {
  pendingCompletion = null;
  current = Object.freeze({ refusal, scope, append: true });
  emit();
};

/**
 * An append that was in flight when that one was refused publishes a history step the reason has to survive, so the
 * reason moves over that step. Any other step leaves it behind, like every command reason.
 */
export const carryAppendRefusal = (from: string, to: string): void => {
  if (!current?.append || current.scope !== from) return;
  pendingCompletion = null;
  current = Object.freeze({ ...current, scope: to });
  emit();
};

/** An append that is admitted answers the refusal of an earlier one. */
export const retireAppendRefusal = (): void => {
  if (current?.append) clearCommandStatus();
};

/** Retires the stored reason if it has this code, for a reason whose cause ended without the scope changing. */
export const retireCommandRefusal = (code: RasterCommandRefusal['code']): void => {
  if (current?.refusal.code === code) clearCommandStatus();
};

/**
 * Retires the stored reason if it was reported in `scope`, the scope the app has just left. A scope that is merely
 * different is not enough to drop it: a reason reported for the scope being entered, or a later one, is kept.
 */
export const retireCommandStatusFor = (scope: string): void => {
  if (current === null || current.scope !== scope) return;
  clearCommandStatus();
};

const subscribe = (listener: () => void) => {
  listeners = [...listeners, listener];
  return () => {
    listeners = listeners.filter((entry) => entry !== listener);
  };
};

const getSnapshot = () => current;

export const useCommandStatus = (): CommandStatus | null => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

/**
 * The same rule for a command that does have a panel (Curves, Filter Gallery): the panel's own last
 * refusal, kept by the hook that ran it and shown only while `scope` is the one it was reported in.
 * Local state rather than this module's store, because the panel is where its reason belongs.
 */
export const useScopedCommandFailure = (scope: string) => {
  const [status, setStatus] = useState<{ scope: string; refusal: RasterCommandRefusal | null }>({
    scope,
    refusal: null,
  });
  if (status.scope !== scope) setStatus({ scope, refusal: null });
  const committedScopeRef = useRef<string | null>(null);
  const pendingRef = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    committedScopeRef.current = scope;
    return () => {
      committedScopeRef.current = null;
      pendingRef.current = null;
    };
  }, [scope]);

  const begin = useCallback((): ((result: RasterCommandResult) => void) => {
    if (committedScopeRef.current !== scope) return () => {};
    const invocation = Symbol();
    pendingRef.current = invocation;
    return (result) => {
      if (pendingRef.current !== invocation) return;
      pendingRef.current = null;
      setStatus({ scope, refusal: result.ok ? null : result.refusal });
    };
  }, [scope]);
  return { failure: status.scope === scope ? status.refusal : null, begin };
};
