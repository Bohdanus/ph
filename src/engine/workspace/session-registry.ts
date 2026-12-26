/**
 * PEWORK-574 (R1B-STORE, slice 1): the production session registry, as a pure immutable reducer.
 *
 * WHY. `session-identity.ts` (PEWORK-283/337) compares a captured token with an observation, but nothing yet owns the
 * sessions the observation describes. This module is that owner: an ordered list of sessions, each with a provider
 * minted, never reused lifetime id, a revision and a branch revision, the single authoritative record of its accepted
 * state, and the workspace's active id and activation epoch. It holds no React, store, DOM or timer.
 *
 * WHAT IT GUARANTEES.
 *  - Identity is the generated id and nothing else. A label (a file basename, say) is display text: two sessions
 *    with the same label, or whose payloads reuse the same row and layer ids, never see each other.
 *  - One authoritative record per id: the payload lives inside the session, so there is no second table to drift.
 *  - Every operation names its target. A missing, closed or malformed target is a typed refusal, never a fallback
 *    to "the active session": falling back is exactly the failure the identity tokens exist to prevent.
 *  - A closed id is never minted again (ordinals only increase) and reports `closed`, so a late callback holding a
 *    token from before the close is refused as closed, not mistaken for a different, newer session.
 *  - Ids are unique ACROSS registries too: each registry mints under its own random instance nonce, so a token kept from
 *    an older registry (a remounted workspace, say) names an id the new one never minted and reads `missing-target`.
 *  - Closing the active session leaves NO session active. Activating a survivor is a separate, explicit step the
 *    caller takes only after its own admission succeeds (the low-memory close path never needs a second presentation).
 *  - Opening a session never changes which one is active, except into an empty workspace; switching is explicit.
 *
 * WHAT IT DOES NOT DO. It does not decide admission or memory, persist anything, touch recovery, or expose a second
 * open route. The first production consumer mirrors today's single document through it and stays single photo.
 */
import {
  captureDataToken,
  capturePresentationToken,
  type DataToken,
  type PresentationToken,
  type SessionLifetimeId,
  type SessionObservation,
} from './session-identity.ts';

export type SessionRecord<T> = Readonly<{
  id: SessionLifetimeId;
  /** Display text only. Never used to find, compare or merge sessions. */
  label: string;
  revision: number;
  branchRevision: number;
  /** The one authoritative accepted state of this session. */
  data: T;
}>;

export type SessionRegistry<T> = Readonly<{
  /** Open sessions in the order they were opened. */
  sessions: readonly SessionRecord<T>[];
  /** Ids whose lifetime has ended. Kept so a stale token reads `closed`, and so ids are never reissued. */
  closedIds: readonly SessionLifetimeId[];
  activeId: SessionLifetimeId | null;
  activationEpoch: number;
  /** Next ordinal to mint; only ever increases. */
  nextOrdinal: number;
  /** Random per-registry nonce, part of every minted id, so two registries never mint the same id. */
  instanceId: string;
}>;

export type RegistryRefusal = 'missing-target' | 'closed' | 'malformed-target';

export type RegistryResult<T> =
  | Readonly<{ ok: true; registry: SessionRegistry<T> }>
  | Readonly<{ ok: false; reason: RegistryRefusal; registry: SessionRegistry<T> }>;

export type OpenResult<T> = Readonly<{ registry: SessionRegistry<T>; id: SessionLifetimeId }>;

const ID_PREFIX = 'session-';

/** A random nonce for one registry. `crypto.randomUUID` where available; the fallback only has to differ between instances. */
function mintInstanceId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${(fallbackCounter++).toString(36)}`;
}
let fallbackCounter = 0;

export function createSessionRegistry<T>(): SessionRegistry<T> {
  return Object.freeze({
    sessions: Object.freeze([]),
    closedIds: Object.freeze([]),
    activeId: null,
    activationEpoch: 0,
    nextOrdinal: 1,
    instanceId: mintInstanceId(),
  });
}

const freeze = <T>(registry: SessionRegistry<T>): SessionRegistry<T> =>
  Object.freeze({
    ...registry,
    sessions: Object.freeze([...registry.sessions]),
    closedIds: Object.freeze([...registry.closedIds]),
  });

const refused = <T>(registry: SessionRegistry<T>, reason: RegistryRefusal): RegistryResult<T> =>
  Object.freeze({ ok: false, reason, registry });

const ok = <T>(registry: SessionRegistry<T>): RegistryResult<T> =>
  Object.freeze({ ok: true, registry: freeze(registry) });

/** Reads the target of an operation: absent or malformed is refused, a closed id is reported as closed. */
function locate<T>(registry: SessionRegistry<T>, target: unknown): { reason: RegistryRefusal } | { index: number } {
  if (typeof target !== 'string' || target.length === 0) return { reason: 'malformed-target' };
  const index = registry.sessions.findIndex((session) => session.id === target);
  if (index >= 0) return { index };
  return { reason: registry.closedIds.includes(target) ? 'closed' : 'missing-target' };
}

/**
 * Opens a session with a freshly minted id. The first session of an empty workspace becomes active (epoch advances);
 * any later one is added inactive and the active session, its epoch and its data are untouched.
 */
export function openSession<T>(registry: SessionRegistry<T>, input: { label: string; data: T }): OpenResult<T> {
  const id = `${ID_PREFIX}${registry.instanceId}-${registry.nextOrdinal}`;
  const record: SessionRecord<T> = Object.freeze({
    id,
    label: input.label,
    revision: 0,
    branchRevision: 0,
    data: input.data,
  });
  const becomesActive = registry.activeId === null && registry.sessions.length === 0;
  return Object.freeze({
    id,
    registry: freeze({
      ...registry,
      sessions: [...registry.sessions, record],
      activeId: becomesActive ? id : registry.activeId,
      activationEpoch: becomesActive ? registry.activationEpoch + 1 : registry.activationEpoch,
      nextOrdinal: registry.nextOrdinal + 1,
    }),
  });
}

/** Makes `target` the active session. Re-activating the already active one is a no-op and keeps the epoch. */
export function activateSession<T>(registry: SessionRegistry<T>, target: unknown): RegistryResult<T> {
  const found = locate(registry, target);
  if ('reason' in found) return refused(registry, found.reason);
  const id = registry.sessions[found.index].id;
  if (registry.activeId === id) return Object.freeze({ ok: true, registry });
  return ok({ ...registry, activeId: id, activationEpoch: registry.activationEpoch + 1 });
}

/**
 * Ends `target`'s lifetime. Only that session is removed; every other record is the same object afterwards. If it was
 * the active session, nothing is active until the caller activates a survivor (and the epoch advances, so a callback
 * that began under the closed session's activation cannot be accepted).
 */
export function closeSession<T>(registry: SessionRegistry<T>, target: unknown): RegistryResult<T> {
  const found = locate(registry, target);
  if ('reason' in found) return refused(registry, found.reason);
  const closing = registry.sessions[found.index];
  const wasActive = registry.activeId === closing.id;
  return ok({
    ...registry,
    sessions: registry.sessions.filter((_, index) => index !== found.index),
    closedIds: [...registry.closedIds, closing.id],
    activeId: wasActive ? null : registry.activeId,
    activationEpoch: wasActive ? registry.activationEpoch + 1 : registry.activationEpoch,
  });
}

export type ParkResult<T> =
  RegistryResult<T> | Readonly<{ ok: false; reason: 'not-active'; registry: SessionRegistry<T> }>;

/**
 * Leaves the workspace with NO active session while `target`, the one that was active, stays open holding `data` (PEWORK-581:
 * the photo being closed at the memory limit cannot wait for a neighbour to be prepared). The epoch advances, so a callback that
 * began under the parked session's activation cannot be accepted. Only the active session can be parked.
 */
export function parkActiveSession<T>(registry: SessionRegistry<T>, target: unknown, data: T): ParkResult<T> {
  const saved = updateSessionData(registry, target, { data });
  if (!saved.ok) return saved;
  if (registry.activeId !== target) return Object.freeze({ ok: false, reason: 'not-active', registry });
  return ok({ ...saved.registry, activeId: null, activationEpoch: registry.activationEpoch + 1 });
}

/**
 * Replaces the accepted state of exactly one session and advances ITS revision. A different branch (an undo that
 * rewrote the timeline, say) is reported with `branchChanged`, which advances the branch revision instead. Other
 * sessions are untouched, the same objects.
 */
export function updateSessionData<T>(
  registry: SessionRegistry<T>,
  target: unknown,
  update: { data: T; label?: string; branchChanged?: boolean }
): RegistryResult<T> {
  const found = locate(registry, target);
  if ('reason' in found) return refused(registry, found.reason);
  const current = registry.sessions[found.index];
  const next: SessionRecord<T> = Object.freeze({
    ...current,
    label: update.label ?? current.label,
    data: update.data,
    revision: current.revision + 1,
    branchRevision: update.branchChanged ? current.branchRevision + 1 : current.branchRevision,
  });
  return ok({
    ...registry,
    sessions: registry.sessions.map((session, index) => (index === found.index ? next : session)),
  });
}

/** The record of one session, or null: never the active one by default. */
export function getSession<T>(registry: SessionRegistry<T>, target: unknown): SessionRecord<T> | null {
  const found = locate(registry, target);
  return 'index' in found ? registry.sessions[found.index] : null;
}

/** What `session-identity.ts` needs to judge a token against `target` now. Null when the target never existed. */
export function observeSession<T>(registry: SessionRegistry<T>, target: unknown): SessionObservation | null {
  if (typeof target !== 'string' || target.length === 0) return null;
  const found = locate(registry, target);
  if ('index' in found) {
    const session = registry.sessions[found.index];
    return Object.freeze({
      sessionId: session.id,
      revision: session.revision,
      branchRevision: session.branchRevision,
      closed: false,
      active: registry.activeId === session.id,
      activationEpoch: registry.activationEpoch,
    });
  }
  if (found.reason !== 'closed') return null;
  // The closed record's last revisions are not kept: a closed session is judged `closed` before any revision.
  return Object.freeze({
    sessionId: target,
    revision: 0,
    branchRevision: 0,
    closed: true,
    active: false,
    activationEpoch: registry.activationEpoch,
  });
}

/** A data token for `target`'s current content, or null when it is not an open session. */
export function dataTokenFor<T>(registry: SessionRegistry<T>, target: unknown): DataToken | null {
  const session = getSession(registry, target);
  return session
    ? captureDataToken({ sessionId: session.id, revision: session.revision, branchRevision: session.branchRevision })
    : null;
}

/** A presentation token for `target` in the current activation epoch, or null when it is not an open session. */
export function presentationTokenFor<T>(registry: SessionRegistry<T>, target: unknown): PresentationToken | null {
  const session = getSession(registry, target);
  return session
    ? capturePresentationToken({
        sessionId: session.id,
        revision: session.revision,
        branchRevision: session.branchRevision,
        activationEpoch: registry.activationEpoch,
      })
    : null;
}
