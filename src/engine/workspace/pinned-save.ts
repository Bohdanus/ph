/**
 * PEWORK-580 (R1B-SAVE, slice 1): a pinned save as a pure decision layer over the session registry.
 *
 * WHY. A save of photo A is asynchronous. While the encoder runs, the user may switch to photo B, edit A again,
 * close A, or open a different photo with the same file name. The result must be judged against A, never against
 * "whichever tab is active when the encoder finishes", and the bytes handed to the encoder must be A's.
 *
 * WHAT IT GUARANTEES.
 *  - `beginPinnedSave` captures, synchronously and from the named session only, its lifetime id, revision, branch
 *    revision, label and accepted data. The injected `encode` receives exactly that captured data. Nothing here
 *    reads the active session, and nothing reads a registry after an await except the registry the caller passes
 *    to `settlePinnedSave` as "now".
 *  - Each save drains EXACTLY once. The first settle with a well formed outcome consumes the save; every later
 *    settle is refused with `already-settled`, whatever its outcome. A malformed outcome is refused without
 *    consuming it.
 *  - Only a success acknowledges, and only while the very same lifetime id is still open at the same revision and
 *    branch revision. Activation is deliberately not part of that test: A sent to the background is not stale
 *    data, so its exact unchanged version may still be marked clean. An edit (`edited`), a close (`closed`), a
 *    same-label session under a different lifetime id (`replaced`) or an id that never existed (`missing`) refuse.
 *  - Failure and cancellation never acknowledge.
 *  - Settling is a pure decision about the registry: it mutates no registry and never reads or changes any other
 *    session's dirty state. The caller applies an acknowledgement to the saved session only.
 *
 * WHAT IT DOES NOT PROVE. A resolved encode (a generated blob) is not a disk write. `acknowledge: true` means
 * "the encoder handoff reported success for this exact unchanged version", not "bytes reached storage": the UI
 * cannot observe the download. This is the decision layer only; no UI, export or real encoder is wired to it.
 */
import { checkDataToken, captureDataToken, type DataToken, type SessionLifetimeId } from './session-identity.ts';
import { getSession, observeSession, type SessionRegistry } from './session-registry.ts';

/** What the injected encoder reports. A rejected or throwing encoder is a failure. */
export type EncodeResult<O> = Readonly<{ status: 'success'; output: O }> | Readonly<{ status: 'cancelled' }>;

export type EncodeFn<T, O> = (captured: T) => Promise<EncodeResult<O>> | EncodeResult<O>;

export type SaveOutcome<O> =
  | Readonly<{ status: 'success'; output: O }>
  | Readonly<{ status: 'failure'; error: unknown }>
  | Readonly<{ status: 'cancelled' }>;

export type BeginRefusal = 'missing-target' | 'closed' | 'malformed-target';

export type PinnedSave<T> = Readonly<{
  token: DataToken;
  label: string;
  /** Lifetime ids open when the save began: a same-label session outside this set is a replacement, not a sibling. */
  openIdsAtStart: readonly SessionLifetimeId[];
  /** The accepted data captured at save start: what the encoder was given. */
  data: T;
  /** True once the save has been drained by a settle. */
  readonly drained: boolean;
}>;

export type StaleSaveReason = 'edited' | 'closed' | 'replaced' | 'missing';

export type SettleRefusal =
  StaleSaveReason | 'failure' | 'cancelled' | 'already-settled' | 'malformed-save' | 'malformed-outcome';

export type SettleDecision<O> =
  | Readonly<{ acknowledge: true; sessionId: SessionLifetimeId; revision: number; branchRevision: number; output: O }>
  | Readonly<{ acknowledge: false; reason: SettleRefusal; sessionId?: SessionLifetimeId }>;

export type BeginResult<T, O> =
  | Readonly<{ ok: true; pinned: PinnedSave<T>; outcome: Promise<SaveOutcome<O>> }>
  | Readonly<{ ok: false; reason: BeginRefusal }>;

/** One-shot drain state, private to the module; the exposed `drained` flag reads it. */
const drainState = new WeakMap<object, { drained: boolean }>();

const refuse = (reason: SettleRefusal, sessionId?: SessionLifetimeId): SettleDecision<never> =>
  Object.freeze(sessionId === undefined ? { acknowledge: false, reason } : { acknowledge: false, reason, sessionId });

/** Starts a pinned save of exactly `sessionId`. Never falls back to the active session. */
export function beginPinnedSave<T, O>(
  registry: SessionRegistry<T>,
  sessionId: unknown,
  encode: EncodeFn<T, O>
): BeginResult<T, O> {
  if (typeof sessionId !== 'string' || sessionId.length === 0)
    return Object.freeze({ ok: false, reason: 'malformed-target' });
  const session = getSession(registry, sessionId);
  if (session === null) {
    return Object.freeze({ ok: false, reason: registry.closedIds.includes(sessionId) ? 'closed' : 'missing-target' });
  }
  const state = { drained: false };
  const pinned = Object.freeze({
    token: captureDataToken({
      sessionId: session.id,
      revision: session.revision,
      branchRevision: session.branchRevision,
    }),
    label: session.label,
    openIdsAtStart: Object.freeze(registry.sessions.map((s) => s.id)),
    data: session.data,
    get drained() {
      return state.drained;
    },
  }) as PinnedSave<T>;
  drainState.set(pinned, state);
  // The captured data is passed by value now; the encoder never sees the registry again.
  const outcome = (async (): Promise<SaveOutcome<O>> => {
    try {
      const result = await encode(pinned.data);
      if (result && result.status === 'success') return Object.freeze({ status: 'success', output: result.output });
      if (result && result.status === 'cancelled') return Object.freeze({ status: 'cancelled' });
      return Object.freeze({ status: 'failure', error: new TypeError('encode returned an unknown result') });
    } catch (error) {
      return Object.freeze({ status: 'failure', error });
    }
  })();
  return Object.freeze({ ok: true, pinned, outcome });
}

/**
 * Decides what a finished save may do, against `registryNow`. Pure with respect to the registry; the only state it
 * changes is the save's own one-shot drain flag.
 */
export function settlePinnedSave<T, O>(
  registryNow: SessionRegistry<T>,
  pinned: PinnedSave<T>,
  outcome: SaveOutcome<O>
): SettleDecision<O> {
  const state = typeof pinned === 'object' && pinned !== null ? drainState.get(pinned) : undefined;
  if (state === undefined) return refuse('malformed-save');
  const status = typeof outcome === 'object' && outcome !== null ? outcome.status : undefined;
  if (status !== 'success' && status !== 'failure' && status !== 'cancelled') return refuse('malformed-outcome');
  if (state.drained) return refuse('already-settled', pinned.token.sessionId);
  state.drained = true;
  const sessionId = pinned.token.sessionId;
  if (status === 'failure') return refuse('failure', sessionId);
  if (status === 'cancelled') return refuse('cancelled', sessionId);

  const check = checkDataToken(pinned.token, observeSession(registryNow, sessionId));
  if (check.ok) {
    return Object.freeze({
      acknowledge: true,
      sessionId,
      revision: pinned.token.revision,
      branchRevision: pinned.token.branchRevision,
      output: (outcome as { output: O }).output,
    });
  }
  switch (check.reason) {
    case 'revision-changed':
    case 'branch-changed':
      return refuse('edited', sessionId);
    case 'closed':
    case 'missing-target':
    case 'other-session': {
      const replaced = registryNow.sessions.some(
        (s) => s.id !== sessionId && s.label === pinned.label && !pinned.openIdsAtStart.includes(s.id)
      );
      if (replaced) return refuse('replaced', sessionId);
      return refuse(check.reason === 'closed' ? 'closed' : 'missing', sessionId);
    }
    default:
      return refuse('missing', sessionId);
  }
}

/**
 * Convenience: begins, awaits the encoder, then settles against `getRegistry()` read AFTER the await. The registry
 * it reads is the caller's whole workspace, never "the active tab"; the decision is about the pinned session only.
 */
export async function runPinnedSave<T, O>(
  registry: SessionRegistry<T>,
  sessionId: unknown,
  encode: EncodeFn<T, O>,
  getRegistry: () => SessionRegistry<T>
): Promise<
  | Readonly<{ started: false; reason: BeginRefusal }>
  | Readonly<{ started: true; pinned: PinnedSave<T>; decision: SettleDecision<O> }>
> {
  const begun = beginPinnedSave(registry, sessionId, encode);
  if (!begun.ok) return Object.freeze({ started: false, reason: begun.reason });
  const outcome = await begun.outcome;
  return Object.freeze({
    started: true,
    pinned: begun.pinned,
    decision: settlePinnedSave(getRegistry(), begun.pinned, outcome),
  });
}
