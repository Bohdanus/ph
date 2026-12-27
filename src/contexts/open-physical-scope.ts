/**
 * The physical custody of the Open lane that outlives a provider (PEWORK-1672, PEMSG-7517).
 *
 * A lane keeps its own logical custody: who may start, which hold is live, which claim may publish. It is built inside the file
 * provider, so a provider that is replaced (not an effect replay, which keeps the lane, but a new provider identity) is a new
 * lane. The old one's decode, or its Add Photo or Recover command, is still allocating memory that nobody has confirmed gone,
 * and the new lane knows nothing of it. This scope is what both can see: the tokens of every custody that is decoding, with the
 * name of the file, from the moment a decode starts until the lane that started it has ended that custody: when its work has
 * settled, or when the command that holds it gives it back. A custody a command keeps on purpose, because memory is not confirmed
 * gone (Add Photo after a failed cleanup), stays in the scope as it stays in its lane, and now also for a replaced provider. A lane
 * takes no custody while the scope names one it does not hold itself, and refuses with the file's name; such a refusal is never
 * marked stuck, since the clock that counts a custody's age is the owning lane's.
 *
 * It keeps no document, file or data of a command: tokens and names, and the notice of each mounted lane (removed at unmount), so
 * nothing retired is kept alive. It is not a second lock: each lane still ends only its own tokens, and a stale release of a
 * retired lane ends nothing of a newer one.
 */
export interface OpenPhysicalScope {
  /** Custody tokens that are decoding or running a command's own work, with the file they were taken for. */
  readonly decoding: Map<symbol, string>;
  /** Told when a custody ends in another lane, so a notice that a command was refused for want of it is not left standing. */
  readonly listeners: Map<object, () => void>;
}

export function createOpenPhysicalScope(): OpenPhysicalScope {
  return { decoding: new Map(), listeners: new Map() };
}

/** What the app's provider uses: one per page, the scope of the one editor. A lane made without it has a scope of its own. */
const appScope: OpenPhysicalScope = createOpenPhysicalScope();

export const openPhysicalScope = (): OpenPhysicalScope => appScope;

/** Test cleanup: a test that left a decode pending must not make the next test's provider refuse. */
export function clearOpenPhysicalScope(): void {
  appScope.decoding.clear();
  appScope.listeners.clear();
}
