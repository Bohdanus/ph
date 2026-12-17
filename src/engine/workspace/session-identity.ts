/**
 * PEWORK-283 (ARCH-12-M-I0a1): session identity tokens for a multi-document workspace, as a pure primitive.
 *
 * WHY. A callback that began in session A (an import, a save acknowledgement, a canvas publish) must be accepted
 * or refused against the CURRENT state of A, never against "whatever document is active now", and never by an
 * identity that cannot tell A -> B -> A from "nothing happened". `PEWORK-278` models the rule as an executable
 * contract; this is the small real primitive that rule needs, with no store, React or DOM behind it.
 *
 * TWO KINDS OF TOKEN, distinguished by a type discriminant:
 *  - DATA token `{ kind: 'data', sessionId, revision, branchRevision }`: the result belongs to a session's
 *    content (an import into it, a save of it). It survives activation changes: A -> B -> A does not stale it.
 *    It goes stale when the session's revision or branch moves, or the session is closed or missing.
 *  - PRESENTATION token `{ kind: 'presentation', ..., activationEpoch }`: the result is shown on the canvas. It
 *    also needs the session to be the ACTIVE one at the SAME activation epoch, so a callback begun in A before
 *    A -> B -> A is refused after the round trip even though A's revisions never moved.
 *
 * WHAT IT DOES NOT DO. It owns no counters and mints no ids: the provider owns the session lifetime ids (never
 * reused), the revisions and the activation epoch, and increments them; this module only captures what it is
 * handed and compares it with what it is handed later. It never resolves a global active document, which is the
 * failure it exists to prevent: every compare takes the current observation of the token's target explicitly.
 *
 * REUSE VERDICT. `EditIdentity` in `src/engine/history/edit-admission.ts` (PEWORK-84) answers a different
 * question (is this pixel edit still against the same layer, selection and algorithm) and has no session
 * lifetime, no activation epoch and no data/presentation split; its `Object.is` field-by-field comparison is
 * the convention followed here. `AssetRegistry` keys by document id, so a session id can be used as that id.
 *
 * FAIL CLOSED. A token or observation that is malformed (a non-string id, a negative or fractional number, a
 * forged object) is a refusal, never a throw and never a match; `NaN` equals nothing, itself included.
 */

/** A provider-owned, never-reused session lifetime id. Any non-empty string; this module does not generate it. */
export type SessionLifetimeId = string;

export type DataToken = Readonly<{
  kind: 'data';
  sessionId: SessionLifetimeId;
  revision: number;
  branchRevision: number;
}>;

export type PresentationToken = Readonly<{
  kind: 'presentation';
  sessionId: SessionLifetimeId;
  revision: number;
  branchRevision: number;
  /** The provider's activation epoch when the token was taken. */
  activationEpoch: number;
}>;

/** What the caller reports about the token's target session NOW. */
export type SessionObservation = Readonly<{
  sessionId: SessionLifetimeId;
  revision: number;
  branchRevision: number;
  /** The session's lifetime has ended; its id is never reused. */
  closed: boolean;
  /** This session is the active one right now. */
  active: boolean;
  /** The provider's current activation epoch. */
  activationEpoch: number;
}>;

export type StaleReason =
  | 'missing-target'
  | 'closed'
  | 'other-session'
  | 'revision-changed'
  | 'branch-changed'
  | 'not-active'
  | 'activation-changed'
  | 'wrong-kind'
  | 'malformed';

export type TokenCheck = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: StaleReason }>;

const OK: TokenCheck = Object.freeze({ ok: true });
const refuse = (reason: StaleReason): TokenCheck => Object.freeze({ ok: false, reason });

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function requireId(value: unknown, label: string): string {
  if (!isId(value)) throw new TypeError(`${label} must be a non-empty string, got ${String(value)}`);
  return value;
}
function requireCount(value: unknown, label: string): number {
  if (!isCount(value)) throw new RangeError(`${label} must be a non-negative safe integer, got ${String(value)}`);
  return value;
}

/** Capture a data token from primitive values. Throws on a malformed id or number: capture is the caller's own call. */
export function captureDataToken(input: {
  sessionId: SessionLifetimeId;
  revision: number;
  branchRevision: number;
}): DataToken {
  return Object.freeze({
    kind: 'data',
    sessionId: requireId(input.sessionId, 'sessionId'),
    revision: requireCount(input.revision, 'revision'),
    branchRevision: requireCount(input.branchRevision, 'branchRevision'),
  });
}

/** Capture a presentation token: the data identity plus the activation epoch it was taken in. */
export function capturePresentationToken(input: {
  sessionId: SessionLifetimeId;
  revision: number;
  branchRevision: number;
  activationEpoch: number;
}): PresentationToken {
  return Object.freeze({
    kind: 'presentation',
    sessionId: requireId(input.sessionId, 'sessionId'),
    revision: requireCount(input.revision, 'revision'),
    branchRevision: requireCount(input.branchRevision, 'branchRevision'),
    activationEpoch: requireCount(input.activationEpoch, 'activationEpoch'),
  });
}

/**
 * Each token and observation is READ ONCE into a plain copy, and every decision is made on the copy. A forged
 * object with a getter that returns something different on the second read, or one that throws, therefore cannot
 * make one check see two values: it is `malformed`, or it is judged on the single set of values it handed over.
 */
type ReadToken = Readonly<{
  kind: unknown;
  sessionId: unknown;
  revision: unknown;
  branchRevision: unknown;
  activationEpoch: unknown;
}>;

function readToken(value: unknown): ReadToken | undefined {
  try {
    if (typeof value !== 'object' || value === null) return undefined;
    const r = value as Record<string, unknown>;
    // Own fields only: a token whose fields are inherited from a prototype is not one this module issued.
    const own = (key: string): unknown => (Object.hasOwn(r, key) ? r[key] : undefined);
    return {
      kind: own('kind'),
      sessionId: own('sessionId'),
      revision: own('revision'),
      branchRevision: own('branchRevision'),
      activationEpoch: own('activationEpoch'),
    };
  } catch {
    return undefined;
  }
}

/** The observation as one set of values, or `undefined` when it is not well formed (or a getter threw). */
function readObservation(value: unknown): SessionObservation | undefined {
  try {
    if (typeof value !== 'object' || value === null) return undefined;
    const r = value as Record<string, unknown>;
    const copy = {
      sessionId: r.sessionId,
      revision: r.revision,
      branchRevision: r.branchRevision,
      activationEpoch: r.activationEpoch,
      closed: r.closed,
      active: r.active,
    };
    if (
      !isId(copy.sessionId) ||
      !isCount(copy.revision) ||
      !isCount(copy.branchRevision) ||
      !isCount(copy.activationEpoch) ||
      typeof copy.closed !== 'boolean' ||
      typeof copy.active !== 'boolean'
    ) {
      return undefined;
    }
    return copy as SessionObservation;
  } catch {
    return undefined;
  }
}

/** The data half of both checks, in a fixed order so a refusal names the first thing that is wrong. */
function checkData(
  token: { sessionId: string; revision: number; branchRevision: number },
  observation: SessionObservation | undefined,
  missing: boolean
): TokenCheck {
  if (missing) return refuse('missing-target');
  if (observation === undefined) return refuse('malformed');
  if (observation.closed) return refuse('closed');
  if (observation.sessionId !== token.sessionId) return refuse('other-session');
  if (observation.revision !== token.revision) return refuse('revision-changed');
  if (observation.branchRevision !== token.branchRevision) return refuse('branch-changed');
  return OK;
}

const isMissing = (observation: unknown): boolean => observation === null || observation === undefined;

/**
 * Is this data token still good for its session? Activation is ignored on purpose. `observation` is the
 * token's target session as the caller sees it now; `null` or `undefined` means there is no such session.
 */
export function checkDataToken(token: DataToken, observation: SessionObservation | null | undefined): TokenCheck {
  const t = readToken(token);
  if (t === undefined) return refuse('malformed');
  if (t.kind !== 'data') return refuse(t.kind === 'presentation' ? 'wrong-kind' : 'malformed');
  if (!isId(t.sessionId) || !isCount(t.revision) || !isCount(t.branchRevision)) return refuse('malformed');
  return checkData(
    { sessionId: t.sessionId, revision: t.revision, branchRevision: t.branchRevision },
    readObservation(observation),
    isMissing(observation)
  );
}

/**
 * Is this presentation token still good to publish to the canvas? The data identity must match, the session must
 * be open and ACTIVE, and the activation epoch must be the one the token was taken in.
 */
export function checkPresentationToken(
  token: PresentationToken,
  observation: SessionObservation | null | undefined
): TokenCheck {
  const t = readToken(token);
  if (t === undefined) return refuse('malformed');
  if (t.kind !== 'presentation') return refuse(t.kind === 'data' ? 'wrong-kind' : 'malformed');
  if (!isId(t.sessionId) || !isCount(t.revision) || !isCount(t.branchRevision) || !isCount(t.activationEpoch)) {
    return refuse('malformed');
  }
  const current = readObservation(observation);
  const data = checkData(
    { sessionId: t.sessionId, revision: t.revision, branchRevision: t.branchRevision },
    current,
    isMissing(observation)
  );
  if (!data.ok || current === undefined) return data;
  if (!current.active) return refuse('not-active');
  if (current.activationEpoch !== t.activationEpoch) return refuse('activation-changed');
  return OK;
}

/** True for `any`, which no type-level check can say anything about. */
type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * The value a synchronous publish callback may return: anything whose type has no callable `then` member. A callback whose
 * return type has one (a Promise, a PromiseLike, a hand-written thenable, or a union containing one such as
 * `void | Promise<void>`) maps to `never`, so passing it is a compile error. Plain values, `void` and `any` pass.
 * Limits of a type-level check, stated plainly: a callback whose return type is only `void`, `unknown` or `any`
 * (for example an async function assigned to a variable typed `() => void`, or `publishIfCurrent<void>`) hides its
 * Promise from the compiler and is accepted; and at run time a Promise that does get through is still invoked and
 * returned as is.
 */
export type SynchronousResult<T> =
  IsAny<T> extends true ? T : T extends unknown ? (HasCallableThen<T> extends true ? never : T) : never;

/**
 * True when `T` has a `then` member that could be called, which is what makes a value awaitable. Key presence alone is
 * the wrong test: a string index signature (`Record<string, number>`) or a plain `then: number` has the key and is not
 * thenable, and an absent `then?: undefined` is not either. An optional callable `then` still counts: it may be one.
 */
type HasCallableThen<T> = 'then' extends keyof T
  ? [NonNullable<T['then' & keyof T]>] extends [never]
    ? false
    : [NonNullable<T['then' & keyof T]>] extends [(...args: never[]) => unknown]
      ? true
      : false
  : false;

/**
 * Run `publish` only if the presentation token is still good, and say whether it ran. The callback type admits
 * only a presentation token: a data-only token cannot be passed here (a compile error, and `wrong-kind` at run
 * time for a caller that bypasses the types).
 *
 * The check happens once, immediately before `publish` is called, and cannot cover anything that happens after. So
 * `publish` must be a SYNCHRONOUS commit: it must not return a Promise or other thenable (a compile error). Work that
 * has to wait (decoding, fetching, any `await`) is done first, with the result held outside; then take a FRESH
 * observation of the target and call this with it, so the commit is checked against the session as it is now, not as
 * it was before the wait. A runtime Promise check could only notice the mistake, never undo what the callback had
 * already started, which is why the contract is in the type and not in a run-time guard.
 */
export function publishIfCurrent<T>(
  token: PresentationToken,
  observation: SessionObservation | null | undefined,
  publish: () => T & SynchronousResult<T>
): Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason: StaleReason }> {
  const check = checkPresentationToken(token, observation);
  if (!check.ok) return check;
  return { ok: true, value: publish() as T };
}
