/**
 * The physical custody of the Open lane that outlives a provider (PEWORK-1672, PEMSG-7517).
 *
 * A lane keeps its own logical custody: who may start, which hold is live, which claim may publish. It is built inside the file
 * provider, so a provider that is replaced (not an effect replay, which keeps the lane, but a new provider identity) is a new
 * lane. The old one's decode, or its Add Photo or Recover command, is still allocating memory that nobody has confirmed gone,
 * and the new lane knows nothing of it. This scope is what both can see: the tokens of every hold that has not begun (from the moment
 * a command takes it), and of every custody that is decoding, with the name of the file (from the moment its decode starts). Each
 * stays until the lane that took it has ended it: when its work has settled, or when the command that holds it gives it back. A custody a command keeps on purpose, because memory is not confirmed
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
  /**
   * Custody tokens that are only reserved (PEMSG-7566): a command has taken the hold and has not started to decode, and may be asking
   * a question or showing a chooser first. A lane takes no hold while another lane's is here, so two commands of two lanes are never
   * both asking before either starts; a token leaves when it begins (it is then in `decoding`) or when its lane ends it.
   */
  readonly reserved: Set<symbol>;
  /** Told when a custody ends in another lane, so a notice that a command was refused for want of it is not left standing. */
  readonly listeners: Map<object, () => void>;
  /**
   * Questions asked before a producer starts to decode (PEMSG-7462): each answers whether memory an earlier command owned is still
   * not confirmed freed (a raster that would not close), and tries once more to confirm it. A question that throws is not an
   * answer that the memory is free: it counts as not confirmed. While one says yes, no decode starts: a
   * new file would be read, decoded and given canvases beside memory the page cannot count. They are registered by the
   * module that owns that memory under its own name (so a module evaluated again replaces its question instead of adding one), are
   * not cleared between tests, and are asked only where a producer the lane admits starts to decode (an Open, a drop, Add Photo,
   * Recover): a New and a bare hold decode nothing and are granted, and a paste, which does not go through the lane, is outside it.
   *
   * The lane itself registers one for each refused result whose backing it could not confirm freed (PEWORK-1747), under a key of its
   * own, and the question removes itself once a retry confirms: it keeps producers out for exactly as long as that memory is not
   * confirmed gone, and holds the result it cannot free, never an accepted one.
   */
  readonly unconfirmed: Map<string, () => boolean>;
  /**
   * Told when the Store, or an input route, refused a write because a foreground decode holds the page (PEWORK-1749), so the lane
   * that shows refusals says that a file is being opened instead of the write vanishing without a word. Each mounted lane
   * registers one under itself and removes it at unmount. It decides nothing: the refusal has been made by the time it is told.
   */
  readonly refusals: Map<object, () => void>;
}

export function createOpenPhysicalScope(): OpenPhysicalScope {
  return {
    decoding: new Map(),
    reserved: new Set(),
    listeners: new Map(),
    unconfirmed: new Map(),
    refusals: new Map(),
  };
}

/** What the app's provider uses: one per page, the scope of the one editor. A lane made without it has a scope of its own. */
const appScope: OpenPhysicalScope = createOpenPhysicalScope();

export const openPhysicalScope = (): OpenPhysicalScope => appScope;

/**
 * Test cleanup: a test that left a decode pending must not make the next test's provider refuse. The registered questions are the
 * app's own (a module registers its question when it loads), so they stay.
 */
export function clearOpenPhysicalScope(): void {
  appScope.decoding.clear();
  appScope.reserved.clear();
  appScope.listeners.clear();
  appScope.refusals.clear();
}
