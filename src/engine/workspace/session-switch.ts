/**
 * PEWORK-578 (R1B-SWITCH, slice 1): switching the active photo as prepare-then-publish, as a pure coordinator.
 *
 * THE RULE. Preparing photo B (decoding a presentation, building a canvas) is asynchronous and must not touch photo A.
 * Only when B is ready, and only if nothing relevant moved while it was being prepared, is B made active, and that is ONE
 * synchronous step: the registry's active id and epoch, and the caller's publication (canvas, panels, input target), together.
 * Any other outcome leaves the registry exactly as it was and publishes nothing: A stays active and usable.
 *
 * WHAT IS CHECKED, at the moment of publication, against a FRESH reading of the registry:
 *  - this is still the latest switch request (rapid selections: only the last one may publish; earlier ones are `superseded`);
 *  - the target is still the same open session at the same revision (a data token): a close, edit or reopen is `stale-target`;
 *  - the outgoing session is still active at the SAME activation epoch (a presentation token, through `publishIfCurrent`): if the
 *    active photo changed while B was preparing (a close, another switch, an A to B to A that finished first) the older result is
 *    `stale-active` and never paints. Only the outgoing session's IDENTITY, its being active and the epoch are compared, not its
 *    revisions: A is still the photo the user is editing while B prepares, and an edit of A must not cancel the switch.
 * With NO photo active (the workspace shell, PEWORK-581) there is no outgoing session to compare: the switch is refused unless the
 * caller supplies `publishFromEmpty`, and then it is published only if still nothing is active at the same epoch.
 * A throwing `prepare` is `prepare-failed` (or `superseded`, when a newer request already replaced it) and a throwing `publish` is
 * rolled back to the registry as it was (`publish-failed`): ordinary failure keeps accepted A and creates no history row, because
 * this module has no history to write.
 *
 * ATOMICITY. Activation and publication run inside ONE `commit` step. A store that owns listeners passes its own `commit`, which
 * writes silently while the step runs, restores the registry if it throws, and notifies ONCE at the end of the outermost step
 * whenever the step wrote anything, after a success or a rollback alike (see `workspace-store.ts`); without one, the default
 * restores the registry read before the step on a throw. Writes the step makes reentrantly (publish saving the outgoing photo,
 * say) belong to the step: they stand together on success and are undone together on failure.
 *
 * RELEASE. A preparation that is not published is handed to `discard` (superseded, stale or publish-failed), so a decoded canvas
 * is not leaked; and a newer request aborts the `AbortSignal` given to an older `prepare`, so slow work can stop early.
 *
 * WHAT IT DOES NOT DO. It owns no view, canvas, history, tab chrome or close side effect, and defers nothing about gestures, IME
 * or drafts: the caller must not call `switchTo` while one is mid-flight, or must settle it first (the pending-gesture admission
 * belongs to its owner). Nothing here times anything: tests drive it with controlled promises.
 */
import { capturePresentationToken, checkDataToken, publishIfCurrent } from './session-identity.ts';
import {
  activateSession,
  dataTokenFor,
  getSession,
  observeSession,
  type SessionRecord,
  type SessionRegistry,
} from './session-registry.ts';

export type SwitchRefusal =
  | 'missing-target'
  | 'closed'
  | 'malformed-target'
  | 'no-active-session'
  | 'already-active'
  | 'superseded'
  | 'stale-target'
  | 'stale-active'
  | 'prepare-failed'
  | 'publish-failed';

export type SwitchOutcome = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: SwitchRefusal; error?: unknown }>;

/** An editor-owned logical publication lease; resource ownership remains in the caller's preparation. */
export type SessionPublicationLease = Readonly<{ release: () => void }>;

export type SessionSwitcherDeps<T, P, L extends SessionPublicationLease = SessionPublicationLease> = Readonly<{
  /** The registry as it is right now. Read fresh at every decision. */
  getRegistry: () => SessionRegistry<T>;
  setRegistry: (next: SessionRegistry<T>) => void;
  beginPublication?: (prepared: P, target: SessionRecord<T>) => L | null;
  /**
   * Builds the target's presentation without touching the active photo. May be slow; may reject. `signal` is aborted when a
   * newer switch request supersedes this one.
   */
  prepare: (target: SessionRecord<T>, signal: AbortSignal) => Promise<P>;
  /**
   * The synchronous commit of the prepared presentation (canvas, active id, panels). Must not return a promise.
   * OWNERSHIP: if `publish` throws, the switch is rolled back and `prepared` is handed to `discard`. So `publish` must take
   * ownership of `prepared` (attach the canvas, store the handle) only as its LAST action, after everything that can throw;
   * otherwise a throw after adoption leaves a live resource that `discard` then releases.
   */
  publish: (prepared: P, target: SessionRecord<T>, outgoing: SessionRecord<T>, publication?: L) => void;
  /** Final synchronous reads of the outgoing accepted photo, before changing the registry. Must not publish,
   * allocate new backing, or transfer the preparation's resource ownership. */
  preparePublication?: (prepared: P, target: SessionRecord<T>, outgoing: SessionRecord<T>, publication?: L) => P;
  /**
   * `publish` for a switch that starts with no session active, so there is no outgoing photo to save. Same rules as `publish`.
   * Without it such a switch is refused as `no-active-session`.
   */
  publishFromEmpty?: (prepared: P, target: SessionRecord<T>, publication?: L) => void;
  /**
   * Releases a preparation that will never be published: superseded, stale, or `publish` threw (see its ownership rule). Never
   * called after a successful publish. Called at most once per preparation; its errors are swallowed.
   */
  discard?: (prepared: P, target: SessionRecord<T>) => void;
  /**
   * Runs `step` as one atomic registry transaction: if it throws, the registry is what it was before the step (writes made
   * during the step included) and the error is rethrown. Defaults to restoring the registry read before the step.
   */
  commit?: (step: () => void) => void;
}>;

const refused = (reason: SwitchRefusal, error?: unknown): SwitchOutcome =>
  Object.freeze(error === undefined ? { ok: false, reason } : { ok: false, reason, error });

export function createSessionSwitcher<T, P, L extends SessionPublicationLease = SessionPublicationLease>(
  deps: SessionSwitcherDeps<T, P, L>
) {
  let latestRequest = 0;
  let inFlight: AbortController | null = null;

  const commit =
    deps.commit ??
    ((step: () => void) => {
      const before = deps.getRegistry();
      try {
        step();
      } catch (error) {
        deps.setRegistry(before);
        throw error;
      }
    });

  const release = (prepared: P, target: SessionRecord<T>) => {
    try {
      deps.discard?.(prepared, target);
    } catch {
      // Releasing is best effort: a failing release must not turn a refusal into a throw.
    }
  };

  async function switchTo(target: unknown): Promise<SwitchOutcome> {
    // Every selection is the newest one, even a refused one: choosing the already-active photo while B prepares must cancel B.
    const request = ++latestRequest;
    inFlight?.abort();
    inFlight = null;
    const registry = deps.getRegistry();
    const record = getSession(registry, target);
    if (!record) {
      const probe = activateSession(registry, target);
      return refused(probe.ok ? 'missing-target' : probe.reason);
    }
    const { publishFromEmpty } = deps;
    if (registry.activeId === null && !publishFromEmpty) return refused('no-active-session');
    if (registry.activeId === record.id) return refused('already-active');

    const targetToken = dataTokenFor(registry, record.id)!;
    // The outgoing side is judged by identity, activity and activation epoch only (see the module comment).
    const outgoingId = registry.activeId;
    const outgoingEpoch = registry.activationEpoch;

    const controller = new AbortController();
    inFlight = controller;
    let prepared: P;
    try {
      prepared = await deps.prepare(record, controller.signal);
    } catch (error) {
      if (request !== latestRequest) return refused('superseded');
      inFlight = null;
      return refused('prepare-failed', error);
    }

    if (request !== latestRequest) {
      release(prepared, record);
      return refused('superseded');
    }
    inFlight = null;

    // Fresh reading: everything below is decided against the registry as it is NOW.
    const now = deps.getRegistry();
    const current = getSession(now, record.id);
    if (!current || !checkDataToken(targetToken, observeSession(now, record.id)).ok) {
      release(prepared, record);
      return refused('stale-target');
    }
    let publication: L | undefined;
    try {
      publication = deps.beginPublication?.(prepared, current) ?? undefined;
    } catch (error) {
      release(prepared, record);
      return refused('publish-failed', error);
    }
    if (deps.beginPublication && !publication) {
      release(prepared, record);
      return refused('publish-failed');
    }
    try {
      // Everything that can throw, including a listener reacting to the new registry, is inside the transaction.
      const activate = (publish: () => void) => {
        const activated = activateSession(now, record.id);
        if (!activated.ok) throw new Error(`activation refused: ${activated.reason}`);
        commit(() => {
          deps.setRegistry(activated.registry);
          publish();
        });
      };
      if (outgoingId === null) {
        if (now.activeId !== null || now.activationEpoch !== outgoingEpoch) {
          release(prepared, record);
          return refused('stale-active');
        }
        try {
          activate(() =>
            publication ? publishFromEmpty!(prepared, current, publication) : publishFromEmpty!(prepared, current)
          );
        } catch (error) {
          release(prepared, record);
          return refused('publish-failed', error);
        }
        return Object.freeze({ ok: true });
      }
      const outgoing = getSession(now, outgoingId);
      if (!outgoing) {
        release(prepared, record);
        return refused('stale-active');
      }
      // The token carries A's CURRENT revisions, so only its identity, being active and the captured epoch can refuse it.
      const outgoingToken = capturePresentationToken({
        sessionId: outgoing.id,
        revision: outgoing.revision,
        branchRevision: outgoing.branchRevision,
        activationEpoch: outgoingEpoch,
      });

      let published: ReturnType<typeof publishIfCurrent<void>>;
      try {
        published = publishIfCurrent(outgoingToken, observeSession(now, outgoing.id), () => {
          const ready = deps.preparePublication
            ? publication
              ? deps.preparePublication(prepared, current, outgoing, publication)
              : deps.preparePublication(prepared, current, outgoing)
            : prepared;
          // A synchronous external read can reenter. A published offer is never based on an overtaken registry.
          if (request !== latestRequest || deps.getRegistry() !== now) {
            throw new Error('switch publication was overtaken while preparing');
          }
          activate(() =>
            publication ? deps.publish(ready, current, outgoing, publication) : deps.publish(ready, current, outgoing)
          );
        });
      } catch (error) {
        release(prepared, record);
        return refused('publish-failed', error);
      }
      if (!published.ok) {
        release(prepared, record);
        return refused('stale-active');
      }
      return Object.freeze({ ok: true });
    } finally {
      publication?.release();
    }
  }

  function cancelPending(): void {
    latestRequest++;
    inFlight?.abort();
    inFlight = null;
  }

  return { switchTo, cancelPending };
}
