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
 *    `stale-active` and never paints.
 * A throwing `prepare` is `prepare-failed` and a throwing `publish` is rolled back to the registry as it was (`publish-failed`):
 * ordinary failure keeps accepted A and creates no history row, because this module has no history to write.
 *
 * WHAT IT DOES NOT DO. It owns no view, canvas, history, tab chrome or close side effect, and defers nothing about gestures, IME
 * or drafts: the caller must not call `switchTo` while one is mid-flight, or must settle it first (the pending-gesture admission
 * belongs to its owner). Nothing here times anything: tests drive it with controlled promises.
 */
import { checkDataToken, publishIfCurrent } from './session-identity.ts';
import {
  activateSession,
  dataTokenFor,
  getSession,
  observeSession,
  presentationTokenFor,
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

export type SessionSwitcherDeps<T, P> = Readonly<{
  /** The registry as it is right now. Read fresh at every decision. */
  getRegistry: () => SessionRegistry<T>;
  setRegistry: (next: SessionRegistry<T>) => void;
  /** Builds the target's presentation without touching the active photo. May be slow; may reject. */
  prepare: (target: SessionRecord<T>) => Promise<P>;
  /** The synchronous commit of the prepared presentation (canvas, active id, panels). Must not return a promise. */
  publish: (prepared: P, target: SessionRecord<T>, outgoing: SessionRecord<T>) => void;
}>;

const refused = (reason: SwitchRefusal, error?: unknown): SwitchOutcome =>
  Object.freeze(error === undefined ? { ok: false, reason } : { ok: false, reason, error });

export function createSessionSwitcher<T, P>(deps: SessionSwitcherDeps<T, P>) {
  let latestRequest = 0;

  async function switchTo(target: unknown): Promise<SwitchOutcome> {
    // Every selection is the newest one, even a refused one: choosing the already-active photo while B prepares must cancel B.
    const request = ++latestRequest;
    const registry = deps.getRegistry();
    const record = getSession(registry, target);
    if (!record) {
      const probe = activateSession(registry, target);
      return refused(probe.ok ? 'missing-target' : probe.reason);
    }
    if (registry.activeId === null) return refused('no-active-session');
    if (registry.activeId === record.id) return refused('already-active');

    const targetToken = dataTokenFor(registry, record.id)!;
    const outgoingToken = presentationTokenFor(registry, registry.activeId)!;

    let prepared: P;
    try {
      prepared = await deps.prepare(record);
    } catch (error) {
      return refused('prepare-failed', error);
    }

    if (request !== latestRequest) return refused('superseded');

    // Fresh reading: everything below is decided against the registry as it is NOW.
    const now = deps.getRegistry();
    if (!checkDataToken(targetToken, observeSession(now, record.id)).ok) return refused('stale-target');
    const current = getSession(now, record.id);
    if (!current) return refused('stale-target');

    const before = now;
    let published: ReturnType<typeof publishIfCurrent<void>>;
    try {
      published = publishIfCurrent(outgoingToken, observeSession(now, outgoingToken.sessionId), () => {
        const activated = activateSession(now, record.id);
        if (!activated.ok) throw new Error(`activation refused: ${activated.reason}`);
        // Everything that can throw, including a listener reacting to the new registry, is inside the rollback.
        try {
          deps.setRegistry(activated.registry);
          deps.publish(prepared, current, getSession(now, outgoingToken.sessionId)!);
        } catch (error) {
          deps.setRegistry(before);
          throw error;
        }
      });
    } catch (error) {
      return refused('publish-failed', error);
    }
    if (!published.ok) return refused('stale-active');
    return Object.freeze({ ok: true });
  }

  return { switchTo };
}
