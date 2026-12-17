/**
 * PEWORK-578 (slice 2): the ONE named owner of the session registry, as an external store.
 *
 * The registry from session-registry.ts is a pure reducer; something has to hold the current value and be the only code that
 * writes it. This is that holder. It is a plain subscribe/getSnapshot store, so React reads it with useSyncExternalStore (the repo's
 * pattern for external state) and nothing else can replace the registry: the writers are `open`, `close`, `update` and `switchTo`,
 * and `switchTo` goes through the prepare-then-publish switcher so a stale preparation cannot activate anything.
 *
 * Not in this slice, and why: it is NOT yet attached to StoreContext. A background photo has to keep its own document state while
 * another one is active, and how that state is snapshotted and restored (REPLACE_DOCUMENT mints a fresh document id and drops
 * selection/view, so it cannot be the restore path as it is) is a design decision recorded on the card, not something to guess here.
 * Until then nothing constructs this store outside tests, so default behavior cannot change.
 */
import {
  activateSession,
  closeSession,
  createSessionRegistry,
  openSession,
  updateSessionData,
  type RegistryResult,
  type SessionRecord,
  type SessionRegistry,
} from './session-registry.ts';
import { createSessionSwitcher, type SwitchOutcome } from './session-switch.ts';

export type WorkspaceStoreOptions<T, P> = Readonly<{
  prepare: (target: SessionRecord<T>) => Promise<P>;
  publish: (prepared: P, target: SessionRecord<T>, outgoing: SessionRecord<T>) => void;
}>;

export function createWorkspaceStore<T, P>(options: WorkspaceStoreOptions<T, P>) {
  let registry: SessionRegistry<T> = createSessionRegistry<T>();
  const listeners = new Set<() => void>();

  const setRegistry = (next: SessionRegistry<T>) => {
    if (next === registry) return;
    registry = next;
    // Snapshot the set: a listener may unsubscribe while being notified.
    for (const listener of [...listeners]) listener();
  };

  const switcher = createSessionSwitcher<T, P>({
    getRegistry: () => registry,
    setRegistry,
    prepare: options.prepare,
    publish: options.publish,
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
    close: (target: unknown) => apply(closeSession(registry, target)),
    update: (target: unknown, patch: Parameters<typeof updateSessionData<T>>[2]) =>
      apply(updateSessionData(registry, target, patch)),
    switchTo: (target: unknown): Promise<SwitchOutcome> => switcher.switchTo(target),
  };
}

export type WorkspaceStore<T, P> = ReturnType<typeof createWorkspaceStore<T, P>>;
