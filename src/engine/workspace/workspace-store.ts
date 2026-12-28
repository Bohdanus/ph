/**
 * PEWORK-578 (slice 2): the ONE named owner of the session registry, as an external store.
 *
 * The registry from session-registry.ts is a pure reducer; something has to hold the current value and be the only code that
 * writes it. This is that holder. It is a plain subscribe/getSnapshot store, so React reads it with useSyncExternalStore (the repo's
 * pattern for external state) and nothing else can replace the registry: the writers are `open`, `close`, `update`, `parkActive` and
 * `switchTo`, and `switchTo` goes through the prepare-then-publish switcher so a stale preparation cannot activate anything.
 *
 * Not in this slice, and why: it is NOT yet attached to StoreContext. A background photo has to keep its own document state while
 * another one is active, and how that state is snapshotted and restored (REPLACE_DOCUMENT mints a fresh document id and drops
 * selection/view, so it cannot be the restore path as it is) is a design decision recorded on the card, not something to guess here.
 * Until then nothing constructs this store outside tests, so default behavior cannot change.
 *
 * Rules this store keeps (PEWORK-578 review):
 *  - The active session cannot be closed while another session is open: callers switch to a neighbour first (closePhoto does), or
 *    `parkActive` it and then close it. Closing the active session when it is the ONLY one empties the workspace.
 *  - `parkActive` is the only way to leave nothing active while sessions are open (PEWORK-581). From there `switchTo` reaches a
 *    survivor only if the owner supplied `publishFromEmpty`; without it the survivors would be stranded.
 *  - A switch is one transaction: activation and publication (including any write publish makes back into this store) happen
 *    with listeners silent and are undone if anything throws. Listeners are notified ONCE at the end of the outermost step,
 *    whenever the step wrote anything: after a success they see the new registry; after a rollback they see the restored one,
 *    so a reader that peeked at an intermediate snapshot during the step is told to read again.
 *  - Every listener is notified even when one throws. A write that happened stays; listener errors are reported afterwards
 *    through `onListenerError` (default: rethrown asynchronously, like an event listener's error), never thrown into the writer.
 *    A handler that itself throws is reported the same asynchronous way, so notifying can never throw.
 */
import {
  activateSession,
  closeSession,
  createSessionRegistry,
  openSession,
  parkActiveSession,
  updateSessionData,
  type RegistryResult,
  type SessionRecord,
  type SessionRegistry,
} from './session-registry.ts';
import { createSessionSwitcher, type SwitchOutcome, type SessionPublicationLease } from './session-switch.ts';

export type WorkspaceStoreOptions<T, P, L extends SessionPublicationLease = SessionPublicationLease> = Readonly<{
  prepare: (target: SessionRecord<T>, signal: AbortSignal) => Promise<P>;
  beginPublication?: (prepared: P, target: SessionRecord<T>) => L | null;
  publish: (prepared: P, target: SessionRecord<T>, outgoing: SessionRecord<T>, publication?: L) => void;
  preparePublication?: (prepared: P, target: SessionRecord<T>, outgoing: SessionRecord<T>, publication?: L) => P;
  /** `publish` for a switch from a workspace with nothing active (see `parkActive`). Without it such a switch is refused. */
  publishFromEmpty?: (prepared: P, target: SessionRecord<T>, publication?: L) => void;
  /** Releases a preparation the switcher will not publish (superseded, stale, or publish failed). */
  discard?: (prepared: P, target: SessionRecord<T>) => void;
  /** Receives each error a listener throws. Default: rethrown on a microtask, so it surfaces but never breaks the write. */
  onListenerError?: (error: unknown) => void;
}>;

const reportAsync = (error: unknown) => {
  queueMicrotask(() => {
    throw error;
  });
};

export function createWorkspaceStore<T, P, L extends SessionPublicationLease = SessionPublicationLease>(
  options: WorkspaceStoreOptions<T, P, L>
) {
  let registry: SessionRegistry<T> = createSessionRegistry<T>();
  const listeners = new Set<() => void>();
  /** Depth of the running `commit`; while above zero, writes are silent. */
  let transaction = 0;
  const onListenerError = options.onListenerError ?? reportAsync;

  /** Never throws: a listener error goes to the handler, and a handler error is rethrown on a microtask. */
  const notify = () => {
    // Snapshot the set: a listener may unsubscribe while being notified. Every listener runs even if an earlier one threw.
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        try {
          onListenerError(error);
        } catch (handlerError) {
          reportAsync(handlerError);
        }
      }
    }
  };

  /** Counts every accepted write, silent ones included, so a step knows whether it changed anything. */
  let writes = 0;

  const setRegistry = (next: SessionRegistry<T>) => {
    if (next === registry) return;
    registry = next;
    writes++;
    if (transaction === 0) notify();
  };

  /**
   * One atomic step: silent writes, a restore on a throw, and one notification at the outermost level whenever the step wrote
   * anything (success or rollback). Notifying cannot throw, so the step's own outcome is all the caller ever sees.
   */
  const commit = (step: () => void) => {
    const before = registry;
    const writesBefore = writes;
    let failed = false;
    let failure: unknown;
    transaction++;
    try {
      const result: unknown = step();
      // A step must be synchronous: anything it would do after an await would escape the transaction.
      if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
        if (typeof (result as { then?: unknown }).then === 'function') {
          throw new TypeError('workspace commit: the step returned a promise; a step must be synchronous');
        }
      }
    } catch (error) {
      failed = true;
      failure = error;
      registry = before;
    } finally {
      transaction--;
    }
    if (transaction === 0 && writes !== writesBefore) notify();
    if (failed) throw failure;
  };

  const switcher = createSessionSwitcher<T, P, L>({
    getRegistry: () => registry,
    setRegistry,
    prepare: options.prepare,
    beginPublication: options.beginPublication,
    publish: options.publish,
    preparePublication: options.preparePublication,
    publishFromEmpty: options.publishFromEmpty,
    discard: options.discard,
    commit,
  });

  const apply = (result: RegistryResult<T>): boolean => {
    if (!result.ok) return false;
    setRegistry(result.registry);
    return true;
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: (): SessionRegistry<T> => registry,
    open(input: { label: string; data: T }): string {
      const opened = openSession(registry, input);
      setRegistry(opened.registry);
      return opened.id;
    },
    /**
     * Opens a session that is ALREADY the live photo (the caller has just made it live) and makes it the active one, in ONE
     * registry step, so no listener ever sees the registry and the live photo disagree. `saveActive` replaces the data of the
     * session that was active (the photo that has just been parked) in that same step. Returns the new session's id.
     */
    openActive(input: { label: string; data: T }, saveActive?: { id: string; data: T }): string {
      let base = registry;
      if (saveActive) {
        const saved = updateSessionData(base, saveActive.id, { data: saveActive.data });
        if (saved.ok) base = saved.registry;
      }
      const opened = openSession(base, input);
      const activated = activateSession(opened.registry, opened.id);
      setRegistry(activated.ok ? activated.registry : opened.registry);
      return opened.id;
    },
    /** Ends a session. The ACTIVE session is refused while any other session is open: switch away from it first. */
    close: (target: unknown): boolean => {
      if (typeof target === 'string' && target === registry.activeId && registry.sessions.length > 1) return false;
      return apply(closeSession(registry, target));
    },
    /**
     * Saves `data` as the parked state of the ACTIVE session and leaves nothing active, in one registry step. Refused for any
     * other session, and for the only open one, which has no survivor to park for: close that instead.
     */
    parkActive: (target: unknown, data: T): boolean => {
      if (registry.sessions.length < 2) return false;
      const parked = parkActiveSession(registry, target, data);
      if (parked.ok) setRegistry(parked.registry);
      return parked.ok;
    },
    update: (target: unknown, patch: Parameters<typeof updateSessionData<T>>[2]) =>
      apply(updateSessionData(registry, target, patch)),
    switchTo: (target: unknown): Promise<SwitchOutcome> => switcher.switchTo(target),
    /** Invalidate and abort preparation before the workspace owner is torn down. */
    cancelPendingSwitch: (): void => switcher.cancelPending(),
    /**
     * Groups writes made through this store's own writers into one atomic step: all stand or, if `step` throws, none do, and
     * listeners hear once at the end. Steps may nest; only the outermost one notifies. `step` must be synchronous: a step that
     * returns a promise or other thenable is rolled back and a TypeError is thrown.
     */
    commit,
  };
}

export type WorkspaceStore<T, P> = ReturnType<typeof createWorkspaceStore<T, P>>;
