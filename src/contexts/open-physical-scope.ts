/**
 * The physical custody of the Open lane that outlives a provider (PEWORK-1672, PEMSG-7517), and the one authority over it
 * (PEDEC-50 phase 1).
 *
 * A lane keeps its own logical custody: who may start, which hold is live, which claim may publish. It is built inside the file
 * provider, so a provider that is replaced (not an effect replay, which keeps the lane, but a new provider identity) is a new
 * lane. The old one's decode, or its Add Photo or Recover command, is still allocating memory that nobody has confirmed gone,
 * and the new lane knows nothing of it. This scope is what both can see: the custody of every hold that has not begun (from the
 * moment a command takes it), and of every custody that is decoding, with the name of the file (from the moment its decode
 * starts). Each stays until the lane that took it has ended it: when its work has settled, or when the command that holds it gives
 * it back. A custody a command keeps on purpose, because memory is not confirmed gone (Add Photo after a failed cleanup), stays in
 * the scope as it stays in its lane, and now also for a replaced provider. A lane takes no custody while the scope names one it
 * does not hold itself, and refuses with the file's name; such a refusal is never marked stuck, since the clock that counts a
 * custody's age is the owning lane's.
 *
 * It keeps no document, file or data of a command: tokens and names, and the notice of each mounted lane (removed at unmount), so
 * nothing retired is kept alive. It is not a second lock: each lane still ends only its own tokens, and a stale release of a
 * retired lane ends nothing of a newer one.
 *
 * Sealed. The custody, the delegation and every list live in private fields of one object, and nothing hands out the backing or a
 * key of it: an observation is a copy of values (`observe`), a custody is changed only by the token its lane made and never
 * shows, and a registration is undone only by the disposer its own call returned. So a caller that holds the scope can read what is
 * happening but can neither learn a token nor end, start or impersonate a custody that is not its own (PEMSG-7819).
 */

/** The state of a scope as values: what may be said about it, with nothing that can change it. */
export interface ScopeObservation {
  /** The files that are being decoded, in the order they began. */
  readonly decoding: readonly string[];
  /** The holds that have not begun to decode. */
  readonly reserved: number;
  /** The questions that still say memory is not confirmed freed. */
  readonly questions: number;
  /** The lanes that are told when a custody ends. */
  readonly idleWatchers: number;
  /** The lanes that say a refused write. */
  readonly refusalWatchers: number;
}

/** What held the page when a write was refused: a file being opened, or a topology command (a switch or a close). */
export type RefusalReason = 'open' | 'topology' | 'heavy';

/** What a delegation is: the custody it runs for and whether the command is still allowed to publish under it. */
interface Delegation {
  readonly token: symbol;
  readonly permitted: () => boolean;
  readonly result?: object;
}

/**
 * A heavy release is also the exact operation capability. Only the scope that
 * issued this function may authorize a child producer. The child remains pinned
 * through native submission. If cleanup is still unsettled, its exact receipt
 * stays in this scope and blocks producer/decode and allocating-topology
 * admission until settlement; finishing the child cannot clear that receipt.
 */
declare const heavyReleaseBrand: unique symbol;
export type HeavyRelease = (() => void) & { readonly [heavyReleaseBrand]: true };
export type HeavyResource = Readonly<{
  start(): void;
  current(): boolean;
  finish(): void;
}>;
/** What a pending or active operation (a semantic command that owns the page) keeps in its heavy entry. */
type OperationState = {
  /** Waiting for the optional holder that was there first: no child is attached and no native work starts. */
  pending: boolean;
  /** Ended for good: released, or the page was reset. */
  ended: boolean;
  /**
   * The one judgement of the operation, made once and never revised: `ready` (it holds the page and nothing earlier remains, with the
   * owed memory retried once more) or `debt` (unsettled memory remained: the intent failed). Taken at once when nothing was earlier,
   * and after a promotion only when the page is out of any release callback, so while it waits, is promoted and not yet judged, or
   * has failed, the operation attaches no child and its command writes nothing. A later observer hears the same answer, never a
   * better one: a failed intent stays failed after the debt settles, and a fresh command is the way on.
   */
  settled?: 'ready' | 'debt';
  readonly waiters: Set<(outcome: OperationOutcome) => void>;
};
type HeavyEntry = {
  label: string;
  accepting: boolean;
  children: Set<object>;
  /** Heavy work that an operation may wait for, because its result is optional (a background presentation). */
  optional?: boolean;
  operation?: OperationState;
};

/**
 * How a command that waited for the page was released from waiting: `ready` (it holds the page and no earlier holder remains, and
 * the owed memory was retried once more), `debt` (unsettled memory remains: the command must end truthfully; it still holds the
 * page until it releases), `ended` (released, or the page was reset: nothing is held for it).
 */
export type OperationOutcome = 'ready' | 'debt' | 'ended';
/** Why a command could not take the page. */
export type OperationRefusal = 'topology' | 'custody' | 'operation' | 'heavy' | 'debt';
/**
 * The page held for one semantic command. `owner` is its heavy owner: a composer attaches private children to it, and none is
 * attached while the operation is pending. Releasing ends the operation only; an earlier holder is never released by it.
 */
export type HeldOperation = Readonly<{
  owner: HeavyRelease;
  /** Whether it still holds the page: false once released, or once the page was reset. */
  isHeld(): boolean;
  pending(): boolean;
  /**
   * Whether the promotion was judged healthy and the operation still holds the page: the one predicate that a child's start and a
   * command's write ask. False while it waits, while it is promoted and not yet judged, and for good once the judgement was `debt`.
   */
  ready(): boolean;
  whenReady(notify: (outcome: OperationOutcome) => void): void;
  release(): void;
}>;
export type OperationResult = Readonly<{ held: HeldOperation }> | Readonly<{ refused: OperationRefusal }>;

/** Set by the class body, so the helpers meant for tests can reach the private fields without being members of the class. */
let clearScope: (scope: OpenPhysicalScope) => void;
let beginOwnedHeavyResource: (scope: OpenPhysicalScope, owner: HeavyRelease) => HeavyResource | null;
let isOwnedHeavyResourceCurrent: (scope: OpenPhysicalScope, resource: HeavyResource) => boolean;
let delegateAsDecoder: <T>(scope: OpenPhysicalScope, fn: () => T) => T;

export class OpenPhysicalScope {
  /** Custody tokens that are decoding or running a command's own work, with the file they were taken for. */
  readonly #decoding = new Map<symbol, string>();
  /**
   * Custody tokens that are only reserved (PEMSG-7566): a command has taken the hold and has not started to decode, and may be asking
   * a question or showing a chooser first. A lane takes no hold while another lane's is here, so two commands of two lanes are never
   * both asking before either starts; a token leaves when it begins (it is then in `#decoding`) or when its lane ends it.
   */
  readonly #reserved = new Set<symbol>();
  /** Told when a custody ends in another lane, so a notice that a command was refused for want of it is not left standing. */
  readonly #idleWatchers = new Set<{ readonly owner: object; readonly notify: () => void }>();
  /**
   * Told when the Store, or an input route, refused a write because a foreground decode holds the page (PEWORK-1749), so the lane
   * that shows refusals says that a file is being opened instead of the write vanishing without a word. Each mounted lane
   * registers one under itself and removes it at unmount. It decides nothing: the refusal has been made by the time it is told.
   */
  readonly #refusalWatchers = new Set<{ readonly owner: object; readonly tell: (reason?: RefusalReason) => void }>();
  /**
   * Questions asked before a producer starts to decode (PEMSG-7462): each answers whether memory an earlier command owned is still
   * not confirmed freed (a raster that would not close), and tries once more to confirm it. A question that throws is not an
   * answer that the memory is free: it counts as not confirmed. While one says yes, no decode starts: a new file would be read,
   * decoded and given canvases beside memory the page cannot count. They are registered by the module that owns that memory under
   * its own label, which names it and nothing more: every registration is its own entry, so a second one of the same label never
   * replaces, hides or ends another's (PEMSG-7900), are not cleared between tests, and are
   * asked only where a producer the lane admits starts to decode (an Open, a drop, Add Photo, Recover): a New and a bare hold decode
   * nothing and are granted, and a paste, which does not go through the lane, is outside it.
   *
   * The lane itself registers one for each refused result whose backing it could not confirm freed (PEWORK-1747), under a key of its
   * own, and the question removes itself once a retry confirms: it keeps producers out for exactly as long as that memory is not
   * confirmed gone, and holds the result it cannot free, never an accepted one.
   */
  readonly #questions = new Set<{ readonly label: string; readonly ask: () => boolean }>();
  /** The delegations whose publication is running right now, innermost last. Only ever non-empty inside `delegate`. */
  readonly #running: Delegation[] = [];
  /** Exact settlement receipts survive a provider replacement. The callback may only settle this receipt. */
  readonly #retirements = new Map<object, { attempt: () => boolean; running: boolean }>();
  readonly #settled = new WeakSet<object>();
  /** Known identities, including borrowed/published ones. Weak keys do not retain settled resources. */
  readonly #knownBacking = new WeakSet<object>();
  #checkingMemory = false;
  /** A receipt's attempt has failed since the page last heard that what was owed is settled: only then is its settlement news. */
  #debtWasOwed = false;
  /**
   * The notice that the last debt is settled, while one is queued for the end of this turn; null when none is. It is this notice's own
   * identity that the microtask carries, so a reset between the settlement and the turn's end leaves it with nothing to tell.
   */
  #drainNotice: object | null = null;
  /**
   * The release phases that are open right now: a release callback is executing, whoever runs it (the scope's own retirement
   * attempts, a Store releasing an accepted transition, a disposal list). One page, one set: a phase opened by one provider is seen
   * by every other, and by a provider mounted afterwards, because it lives here and not in a Store. Synchronous by construction.
   * A phase that is the attempt of an exact retirement receipt is stricter than the rest: no topology command may begin in it, not even
   * one that only releases, while in any other phase a release-only topology command (the retirement of a parked photo) may.
   */
  readonly #phases = new Set<{ readonly retirement: boolean }>();
  /** Who is told, after the outermost release phase has closed, that the page no longer runs a release callback. */
  readonly #releaseEndWatchers = new Set<() => void>();
  #admittingProducer = false;
  /**
   * The one topology command (Add, Switch, Close, Park, retire) that holds the page right now, whichever Store it belongs to. It is
   * the same page-wide exclusion as `#decoding` and `#reserved`, kept in the same place so that an Open and a topology command can
   * never both hold, and no second lock sits beside this one (PEMSG-7995, PEDEC-50: one authority).
   */
  #topology: object | null = null;
  /**
   * The heavy work (a durable composition's pending bitmaps) that holds the page's memory right now. Kept with the custody it
   * excludes, so taking the page for a file and taking it for heavy work are one check on one object, not a custody here and a
   * question registered beside it.
   */
  readonly #heavy = new Set<HeavyEntry>();
  readonly #heavyOwners = new WeakMap<HeavyRelease, HeavyEntry>();
  readonly #heavyResources = new WeakSet<HeavyResource>();

  static {
    beginOwnedHeavyResource = (scope, owner) => scope.#beginHeavyResource(owner);
    isOwnedHeavyResourceCurrent = (scope, resource) => scope.#heavyResources.has(resource) && resource.current();
    clearScope = (scope) => {
      scope.#decoding.clear();
      scope.#reserved.clear();
      scope.#idleWatchers.clear();
      scope.#refusalWatchers.clear();
      scope.#running.length = 0;
      scope.#topology = null;
      scope.#endOperations();
      scope.#heavy.clear();
      scope.#phases.clear();
      scope.#releaseEndWatchers.clear();
      scope.#drainNotice = null;
    };
    delegateAsDecoder = (scope, fn) => {
      const [token] = scope.#decoding.keys();
      return token ? scope.delegate(token, () => true, fn) : fn();
    };
  }

  // ---- Custody. Changed only with the token the lane made for it.

  /**
   * Takes the hold for `token`, only while nothing else holds: a decode of any lane, or a hold that has not begun. False, and nothing
   * taken, otherwise. Atomic with the check, so two commands never both hold.
   */
  hold(token: symbol): boolean {
    if (
      this.#checkingMemory ||
      this.#admittingProducer ||
      this.#phases.size > 0 ||
      this.#decoding.size > 0 ||
      this.#reserved.size > 0 ||
      this.#topology !== null ||
      this.#heavy.size > 0
    )
      return false;
    this.#reserved.add(token);
    return true;
  }

  /** Promote the exact held reservation only if callback-free custody is still clear. */
  startDecoding(token: symbol, file: string): boolean {
    if (
      !this.#reserved.has(token) ||
      this.hasUnsettledMemory() ||
      this.#phases.size > 0 ||
      this.#heavy.size > 0 ||
      this.#topology !== null
    )
      return false;
    this.#reserved.delete(token);
    this.#decoding.set(token, file);
    return true;
  }

  /** Ends the custody `token` holds, a hold or a decode. One that holds nothing here is left alone. */
  release(token: symbol): void {
    this.#decoding.delete(token);
    this.#reserved.delete(token);
  }

  // ---- Observation. Values only.

  /** The file of the decode that holds the page, if one does. */
  decoding(): string | null {
    return this.#decoding.values().next().value ?? null;
  }

  /** Whether any hold that has not begun to decode is taken, in any lane. */
  hasHold(): boolean {
    return this.#reserved.size > 0;
  }

  /** A copy of what the scope holds, as values. */
  observe(): ScopeObservation {
    return {
      decoding: [...this.#decoding.values()],
      reserved: this.#reserved.size,
      questions: this.#questions.size + this.#retirements.size,
      idleWatchers: this.#idleWatchers.size,
      refusalWatchers: this.#refusalWatchers.size,
    };
  }

  // ---- Delegation. The synchronous scope in which the command that holds a custody publishes.

  /**
   * Runs `fn` as the publication of the custody `token` names, for as long as `permitted` says the command may still publish. The
   * delegation is a synchronous scope: it lasts while `fn` runs and never across an `await`. Nothing is checked here: whether the
   * token still holds a decoding custody and whether the permission still holds is asked when a write arrives (`admitsWrites`), so a
   * token that never was or has ended, or a revoked permission, is not an error but admits nothing. Nested scopes are fine.
   */
  delegate<T>(token: symbol, permitted: () => boolean, fn: () => T, result?: object): T {
    this.#running.push({ token, permitted, result });
    try {
      return fn();
    } finally {
      this.#running.pop();
    }
  }

  /**
   * The result receipt of the delegation that is running, or null: an Open's publication runs under the receipt of the exact file
   * it decoded, and the Store then accepts a replacement only with that receipt. A delegation of any other custody has none.
   */
  runningResult(): object | null {
    return this.#running.at(-1)?.result ?? null;
  }

  /**
   * Takes the page for a topology command `owner`: only while no other topology command holds and no custody holds, except that the
   * publication of the custody that decodes may make its own (Add Photo adds the photo its decode produced). Atomic with the check.
   * While a release callback executes an allocating command is refused; a release-only one (the retirement of a parked photo) may
   * begin, since it is itself a release, unless the callback is the attempt of an exact retirement receipt.
   */
  beginTopology(owner: object, mode: 'allocating' | 'release-only' = 'allocating'): boolean {
    if (
      this.#checkingMemory ||
      this.#retiring() ||
      (mode === 'allocating' && this.#phases.size > 0) ||
      this.#admittingProducer ||
      this.#topology !== null ||
      this.#heavy.size > 0
    )
      return false;
    this.#admittingProducer = true;
    try {
      // A release-only Close may remove its own backing while unrelated debt waits.
      // An allocating topology command must first settle earlier receipts.
      if (mode === 'allocating' && this.retryUnsettledMemory()) return false;
      if ((this.#decoding.size > 0 || this.#reserved.size > 0) && !this.#insideValidDelegation()) return false;
      if (mode === 'allocating' && this.hasUnsettledMemory()) return false;
      this.#topology = owner;
      return true;
    } finally {
      this.#admittingProducer = false;
    }
  }

  /** Gives the page back from `owner`. Another owner's is left alone, so a stale release is harmless. */
  endTopology(owner: object): void {
    if (this.#topology !== owner) return;
    this.#topology = null;
    // A lane that was refused for want of the page is told, as when a custody ends.
    this.notifyIdle(owner);
  }

  /** Whether a topology command holds the page. */
  topologyHeld(): boolean {
    return this.#topology !== null;
  }

  /** Only the publication of a custody that DECODES may take the page for the photo it produced: a reservation writes its own blank. */
  #insideValidDelegation(): boolean {
    const inner = this.#running.at(-1);
    return inner !== undefined && this.#decoding.has(inner.token) && this.#delegationAdmits();
  }

  /** Whether a foreground decode holds the page: some custody is decoding, in any lane of the page. */
  holdsPage(): boolean {
    return this.#decoding.size > 0;
  }

  /**
   * Whether a write of the class `owner` may be made now: never while a release callback is executing, whatever delegation is on the
   * stack (a release is cleanup of what was already accepted, not a publication, and no ambient authority may carry an unrelated write
   * out of it); otherwise as `#delegationAdmits` says.
   */
  admitsWrites(): boolean {
    return !this.releaseExecuting() && this.#delegationAdmits();
  }

  /**
   * The delegation rule, without the release phase: outside a delegation, only while nothing decodes; inside one, only while
   * the innermost delegation holds a custody that still decodes and its permission still holds. A permission that throws does not hold.
   * Acquiring heavy custody and a publication's own topology step ask this, not `admitsWrites`: they are not Store writes. The Store
   * takes the page for the presentation of an edit it accepted while that edit's release is still running, so that nothing begins
   * in between; it starts no native work until `watchReleaseEnd` says the release is over. An Open's own publication may take it too.
   */
  #delegationAdmits(): boolean {
    // Inside a delegation only the innermost one speaks, and there is no idle fallback: a publication whose custody ended in the
    // middle of its section, or a nested section that names another or a revoked grant, is refused, not waved through because
    // nothing decodes any more or because an outer section still holds (PEMSG-7900).
    const inner = this.#running.at(-1);
    if (inner) {
      // The permission is asked first and custody is looked at afterwards, so a permission that ends the custody while it answers
      // does not pass on the strength of a check made before it ran (PEMSG-7967).
      let permitted: boolean;
      try {
        permitted = inner.permitted();
      } catch {
        return false;
      }
      // A reservation may publish its own command (a New decodes nothing and writes its blank document as the owner), so a custody
      // that only reserves is as good as one that decodes, for its own delegation and for no one else's.
      return permitted && (this.#decoding.has(inner.token) || this.#reserved.has(inner.token));
    }
    // From the reservation, not from the decode: the page is the first admitted owner's from the moment it holds, so an edit, a
    // replay attempt or a History step is refused while it only reserves (PEMSG-7995).
    return this.#decoding.size === 0 && this.#reserved.size === 0;
  }

  // ---- Notices.

  /** Registers `notify` to be told when a custody ends in a lane other than `owner`. The disposer ends only this registration. */
  watchIdle(owner: object, notify: () => void): () => void {
    const entry = { owner, notify };
    this.#idleWatchers.add(entry);
    return () => {
      this.#idleWatchers.delete(entry);
    };
  }

  /** Tells every lane except `ended` that a custody ended. One that fails strands nothing and does not stop the others. */
  notifyIdle(ended: object): void {
    for (const { owner, notify } of [...this.#idleWatchers]) {
      if (owner === ended) continue;
      try {
        notify();
      } catch (error) {
        try {
          console.error('Open: the notice that another lane is free failed', error);
        } catch {
          // The sink failed; the others are still told.
        }
      }
    }
  }

  /** Registers `tell` to say a refused write. The disposer ends only this registration. */
  watchRefusals(owner: object, tell: (reason?: RefusalReason) => void): () => void {
    const entry = { owner, tell };
    this.#refusalWatchers.add(entry);
    return () => {
      this.#refusalWatchers.delete(entry);
    };
  }

  /**
   * Says, through the lanes that show it, that a write was refused because a file is being opened. A listener that throws does not
   * stop the others or change the refusal, which has already been made.
   */
  announceRefusal(): void {
    // Said as what holds the page: a topology command (a switch, a close) when no file is reserved or decoding, else a file being opened.
    const reason: RefusalReason =
      this.#decoding.size > 0 || this.#reserved.size > 0
        ? 'open'
        : this.#topology !== null
          ? 'topology'
          : this.#heavy.size > 0
            ? 'heavy'
            : 'open';
    for (const { tell } of [...this.#refusalWatchers]) {
      try {
        // The ordinary notice (a file being opened) is told with no reason, as before; only a topology command says what it is.
        if (reason !== 'open') tell(reason);
        else tell();
      } catch (error) {
        try {
          console.error('Open: the notice that a write was refused failed', error);
        } catch {
          // The sink failed; the refusal stands.
        }
      }
    }
  }

  // ---- Heavy work that owns memory the page cannot see yet.

  /**
   * Takes the page for heavy work: no file is reserved or decoded, no topology command begins, and every producer that asks the
   * page's questions is refused, until the returned release is called. Refused (null) while a file holds the page (outside its own
   * publication) or a topology command does. Releasing twice, or after a reset, is harmless.
   */
  holdHeavy(label: string, options?: Readonly<{ optional?: boolean }>): HeavyRelease | null {
    if (this.#checkingMemory || this.#admittingProducer || this.#topology !== null || this.#heavy.size > 0) return null;
    this.#admittingProducer = true;
    try {
      // Retry debt before acquiring, then check ownership again. Both retry and delegation can invoke external code.
      if ((this.#decoding.size > 0 || this.#reserved.size > 0) && !this.#insideValidDelegation()) return null;
      if (this.retryUnsettledMemory()) return null;
      if ((this.#decoding.size > 0 || this.#reserved.size > 0) && !this.#insideValidDelegation()) return null;
      if (this.#topology !== null || this.#heavy.size > 0 || this.#retirements.size > 0) return null;
      const entry: HeavyEntry = { label, accepting: true, children: new Set(), optional: options?.optional === true };
      this.#heavy.add(entry);
      const release = (() => {
        entry.accepting = false;
        this.#finishHeavy(entry);
      }) as HeavyRelease;
      this.#heavyOwners.set(release, entry);
      return release;
    } finally {
      this.#admittingProducer = false;
    }
  }

  #finishHeavy(entry: HeavyEntry): void {
    if (entry.accepting || entry.children.size > 0 || !this.#heavy.delete(entry)) return;
    if (entry.operation) this.#settleWaiters(entry, 'ended');
    this.#promoteOperation();
    // An operation that took over from this entry still holds the page: it is not idle, and nobody is told so.
    if (this.#heavy.size === 0) this.notifyIdle(entry);
  }

  /**
   * Holds the page for one semantic command (a History command, say). Refused, with the reason, while a topology command or a memory
   * check holds the page, while a file reserves or decodes, while another operation exists, while heavy work that is not optional
   * runs, or while unsettled memory stays owed after one more retry. While an optional holder (a background presentation) is still
   * composing, the operation is pending: it holds the page, no producer is admitted and no child is attached, and `whenReady` says
   * when the holder has let go. It does not queue: a second operation is refused, and releasing a pending one removes only itself.
   */
  holdOperation(label: string): OperationResult {
    // `reentrant`: another producer is being admitted right now (the first look only; the second runs under this one's own flag).
    const refusal = (reentrant: boolean): OperationRefusal | null => {
      if (this.#checkingMemory || (reentrant && this.#admittingProducer) || this.#topology !== null) return 'topology';
      for (const held of this.#heavy) {
        if (held.operation) return 'operation';
        if (!held.optional) return 'heavy';
      }
      if ((this.#decoding.size > 0 || this.#reserved.size > 0) && !this.#insideValidDelegation()) return 'custody';
      return null;
    };
    const first = refusal(true);
    if (first) return { refused: first };
    this.#admittingProducer = true;
    try {
      // Retry debt before acquiring, then ask again: the retry can invoke external code.
      if (this.retryUnsettledMemory()) return { refused: 'debt' };
      const second = refusal(false);
      if (second) return { refused: second };
      if (this.#retirements.size > 0) return { refused: 'debt' };
      const operation: OperationState = { pending: this.#heavy.size > 0, ended: false, waiters: new Set() };
      // Nothing was earlier: the debt was retried just now, and the judgement is this one.
      if (!operation.pending) operation.settled = 'ready';
      const entry: HeavyEntry = { label, accepting: true, children: new Set(), operation };
      this.#heavy.add(entry);
      const owner = (() => {
        if (operation.ended) return;
        operation.ended = true;
        entry.accepting = false;
        this.#settleWaiters(entry, 'ended');
        this.#finishHeavy(entry);
      }) as HeavyRelease;
      this.#heavyOwners.set(owner, entry);
      return {
        held: Object.freeze({
          owner,
          isHeld: () => !operation.ended,
          pending: () => operation.pending && !operation.ended,
          ready: () => !operation.ended && operation.settled === 'ready',
          whenReady: (notify: (outcome: OperationOutcome) => void) => {
            if (operation.ended) {
              this.#tell(notify, 'ended', operation);
              return;
            }
            operation.waiters.add(notify);
            if (!operation.pending) this.#scheduleReady(entry);
          },
          release: owner,
        }),
      };
    } finally {
      this.#admittingProducer = false;
    }
  }

  /** Once no other heavy entry remains, the pending operation holds the page for real and its waiters are told, from a microtask. */
  #promoteOperation(): void {
    if (this.#heavy.size !== 1) return;
    const [entry] = this.#heavy;
    if (!entry?.operation?.pending || entry.operation.ended) return;
    entry.operation.pending = false;
    this.#scheduleReady(entry);
  }

  /** Never from inside the release that freed the page: its caller may be in a dispatch or a release phase of its own. */
  #scheduleReady(entry: HeavyEntry): void {
    queueMicrotask(() => {
      const operation = entry.operation;
      if (!operation || operation.ended || operation.pending || !this.#heavy.has(entry)) return;
      if (this.releaseExecuting()) {
        // A release callback runs: ask again when the page says it is over.
        const stop = this.watchReleaseEnd(() => {
          stop();
          this.#scheduleReady(entry);
        });
        return;
      }
      // Judged once, here (a promotion; an operation taken with nothing earlier was judged at its acquisition). Whoever asks next, and
      // whenever, is told what the first was told: a debt that was owed is not forgotten by the next observer, and it is retried here
      // and never in a loop.
      if (!operation.settled) {
        const owed = this.retryUnsettledMemory() || this.#retirements.size > 0;
        operation.settled = owed ? 'debt' : 'ready';
      }
      this.#settleWaiters(entry, operation.settled);
    });
  }

  #settleWaiters(entry: HeavyEntry, outcome: OperationOutcome): void {
    const waiters = entry.operation ? [...entry.operation.waiters] : [];
    entry.operation?.waiters.clear();
    for (const notify of waiters) this.#tell(notify, outcome, entry.operation);
  }

  /**
   * From a microtask, and a notice that throws does not keep the others from being told. An operation released or reset between the
   * moment the notice was queued and the moment it is delivered is told that it ended: a stale `ready` is not a grant.
   */
  #tell(notify: (outcome: OperationOutcome) => void, outcome: OperationOutcome, operation?: OperationState): void {
    queueMicrotask(() => {
      try {
        notify(operation?.ended ? 'ended' : outcome);
      } catch (error) {
        try {
          console.error('Open: the notice that an operation can proceed failed', error);
        } catch {
          // The sink failed; the others are still told.
        }
      }
    });
  }

  /** A reset of the page: every operation is over, and a waiter is told so rather than left waiting. */
  #endOperations(): void {
    for (const entry of this.#heavy) {
      if (!entry.operation || entry.operation.ended) continue;
      entry.operation.ended = true;
      entry.accepting = false;
      this.#settleWaiters(entry, 'ended');
    }
  }

  /**
   * Demonstration for independent heavy operations: attach a private child to
   * the exact still-live operation before reservation or a native factory.
   * Open-specific explicit delegation is intentionally outside this pilot.
   * The returned finish belongs to the resource factory, never the UI consumer.
   */
  #beginHeavyResource(owner: HeavyRelease): HeavyResource | null {
    const entry = this.#heavyOwners.get(owner);
    if (
      !entry?.accepting ||
      // Only a judged-ready operation admits a child; the judgement is never revised, so `current` below need not ask again.
      (entry.operation && entry.operation.settled !== 'ready') ||
      !this.#heavy.has(entry) ||
      this.#reserved.size ||
      this.#decoding.size ||
      this.#topology !== null ||
      this.#checkingMemory ||
      this.#retirements.size
    )
      return null;
    const child = {};
    entry.children.add(child);
    let started = false;
    const current = () =>
      entry.accepting &&
      this.#heavy.has(entry) &&
      entry.children.has(child) &&
      !this.#reserved.size &&
      !this.#decoding.size &&
      this.#topology === null &&
      !this.#checkingMemory &&
      this.#retirements.size === 0;
    const resource = Object.freeze({
      current,
      start() {
        if (started || !current()) throw new Error('Resource producer has no live operation authority');
        started = true;
      },
      finish: () => {
        if (entry.children.delete(child)) this.#finishHeavy(entry);
      },
    });
    this.#heavyResources.add(resource);
    return resource;
  }

  /** Whether heavy work holds the page. */
  heavyHeld(): boolean {
    return this.#heavy.size > 0;
  }

  /**
   * Whether a semantic command (an operation) holds the page, in any Store: waiting, working, or DRAINING. A command that was
   * released or cancelled has no authority left (`ready()` and `isHeld()` say so at once, so nothing it composed can publish and no
   * permit is issued), but the entry leaves the page only when its last child has finished, and until then the page is not free:
   * independent writes stay refused, and no other operation or producer is admitted. A Store refuses the writes that are not the
   * command's own while this holds: the page is one, so this is asked of the page and not of one provider's flag.
   */
  operationHeld(): boolean {
    for (const entry of this.#heavy) if (entry.operation) return true;
    return false;
  }

  // ---- Release phases.

  /**
   * Opens a release phase and returns the one function that closes it: a release callback is about to run (or is running) and, until
   * the phase is closed, no owner write is admitted, no file takes custody (`hold`, `startDecoding`) and no allocating topology command
   * begins, in any Store of the page. A release-only topology command may begin, unless the phase is the attempt of an exact retirement
   * receipt, and heavy custody is not refused: both are things a release itself may need. It only restricts, it never grants. Closing is idempotent and may come in any order, and after the page was reset it does nothing.
   * A phase that is never closed refuses for good, so every opener closes in a `finally` and none holds one across an `await`.
   */
  beginRelease(): () => void {
    return this.#openPhase(false);
  }

  #openPhase(retirement: boolean): () => void {
    const phase = { retirement };
    this.#phases.add(phase);
    return () => {
      if (this.#phases.delete(phase) && this.#phases.size === 0) this.#announceReleaseEnd();
    };
  }

  /**
   * Tells the watchers that no release callback runs, from a microtask: never while the callback that just ended is still
   * unwinding (its caller may be inside the very dispatch that opened the phase), and only if the page is still free by then.
   * A watcher is told once per outermost close and must ask again what it needs; one that throws does not stop the others.
   */
  #announceReleaseEnd(): void {
    if (this.#releaseEndWatchers.size === 0) return;
    queueMicrotask(() => {
      if (this.releaseExecuting()) return;
      for (const notify of [...this.#releaseEndWatchers]) {
        try {
          notify();
        } catch (error) {
          try {
            console.error('Open: the notice that a release ended failed', error);
          } catch {
            // The sink failed; the others are still told.
          }
        }
      }
    });
  }

  /**
   * Asks to be told, once the outermost release phase has closed, that the page runs no release callback. The notice is a hint to
   * ask again (an optional presentation that was put off, say), never a grant, and it is not given while another phase is open.
   * Returns the function that stops it. A reset of the page forgets every watcher.
   */
  watchReleaseEnd(notify: () => void): () => void {
    this.#releaseEndWatchers.add(notify);
    return () => {
      this.#releaseEndWatchers.delete(notify);
    };
  }

  /** Whether the attempt of an exact retirement receipt is executing. */
  #retiring(): boolean {
    for (const phase of this.#phases) if (phase.retirement) return true;
    return false;
  }

  /** Runs `fn` as a release phase and closes it when `fn` returns or throws. */
  runRelease<T>(fn: () => T): T {
    const end = this.beginRelease();
    try {
      return fn();
    } finally {
      end();
    }
  }

  /**
   * Whether a release callback is executing now, in any Store of the page, or the page is retrying its owed retirements (the window
   * in which it runs their attempts). A value, with no callback run to learn it.
   */
  releaseExecuting(): boolean {
    return this.#phases.size > 0 || this.#checkingMemory;
  }

  // ---- Memory that is not confirmed freed.

  /**
   * Registers a question. The label only names it: it is a separate entry from every other, whatever their labels, so one
   * registrant can never replace, mask or end another's unresolved debt. The disposer ends only this registration.
   */
  registerQuestion(label: string, question: () => boolean): () => void {
    const entry = { label, ask: question };
    this.#questions.add(entry);
    return () => {
      this.#questions.delete(entry);
    };
  }

  /** A shared or already-published backing is not a fresh destructive acquisition. */
  noteBacking(backing: object): void {
    this.#knownBacking.add(backing);
  }

  /** Exactly one fresh acquisition may claim this identity, even with no numeric memory policy. */
  claimFreshBacking(backing: object): boolean {
    if (this.#knownBacking.has(backing)) return false;
    this.#knownBacking.add(backing);
    return true;
  }

  /**
   * Record an exact obligation BEFORE its first cleanup call. A producer may retry only the same receipt;
   * an executing receipt is still unsettled, including during reentrant callbacks. Returning true confirms settlement.
   */
  retire(receipt: object, attempt: () => boolean): boolean {
    if (this.#settled.has(receipt)) return true;
    if (!this.#retirements.has(receipt)) this.#retirements.set(receipt, { attempt, running: false });
    return this.#tryRetirement(receipt, false);
  }

  #tryRetirement(receipt: object, report = true): boolean {
    const entry = this.#retirements.get(receipt);
    if (!entry || entry.running) return this.#settled.has(receipt);
    entry.running = true;
    const end = this.#openPhase(true);
    try {
      if (!entry.attempt()) {
        this.#debtWasOwed = true;
        return false;
      }
      this.#settled.add(receipt);
      this.#retirements.delete(receipt);
      if (this.#debtWasOwed && this.#retirements.size === 0) this.#announceDebtSettled();
      return true;
    } catch (error) {
      this.#debtWasOwed = true;
      try {
        if (report) console.error('Physical custody: retirement remains unsettled', error);
      } catch {
        // Logging cannot settle an obligation.
      }
      return false;
    } finally {
      end();
      entry.running = false;
    }
  }

  /**
   * Tells the watchers, from a microtask, that the last memory that was owed has been settled by a retry: a producer that was refused for
   * want of it, and is waiting, has no custody ending to wake it (the debt was not anyone's custody), so this is its notice. Only the
   * settlement of a receipt that had failed, and only when it leaves nothing owed: a retirement that settled at once, a retry that
   * failed, a sweep with nothing in it and a debt that is not the last tell nobody. It is a hint, not an admission: when it runs it looks
   * again, and the watchers are not told while anything holds the page (a debt of its own, an owner, heavy work), whose own end wakes
   * them; while a release callback runs it waits for the page to say that it is over, as a promoted operation does. Never inside the
   * cleanup callback or the retry that settled it, which may be reentrant.
   */
  #announceDebtSettled(): void {
    this.#debtWasOwed = false;
    // A settlement in the same turn as one already queued supersedes it: only the newest notice tells, so the watchers hear once.
    const notice = {};
    this.#drainNotice = notice;
    queueMicrotask(() => this.#tellDebtSettled(notice));
  }

  #tellDebtSettled(notice: object): void {
    // A reset since the settlement took this notice away, and a watcher that came after it is not the one it was for.
    if (this.#drainNotice !== notice) return;
    if (this.releaseExecuting()) {
      // A release callback runs: ask again when the page says it is over.
      const stop = this.watchReleaseEnd(() => {
        stop();
        this.#tellDebtSettled(notice);
      });
      return;
    }
    this.#drainNotice = null;
    if (this.#pageHeldByAnyone()) return;
    this.notifyIdle({});
  }

  /** Whether an owned custody, a topology command, heavy work (an operation included) or debt holds the page. */
  #pageHeldByAnyone(): boolean {
    return (
      this.#decoding.size > 0 ||
      this.#reserved.size > 0 ||
      this.#topology !== null ||
      this.#heavy.size > 0 ||
      this.hasUnsettledMemory()
    );
  }

  /** A backing already committed to destructive retirement cannot be published again. */
  retirementStarted(receipt: object): boolean {
    return this.#retirements.has(receipt) || this.#settled.has(receipt);
  }

  /** A composite job reservation must not be credited while any other settlement is outstanding. */
  hasOtherRetirements(receipt: object): boolean {
    return this.#retirements.size > (this.#retirements.has(receipt) ? 1 : 0);
  }

  /** Callback-free observation, including debt created by a callback after an earlier check. */
  hasUnsettledMemory(): boolean {
    return this.#retirements.size > 0 || this.#checkingMemory;
  }

  /**
   * Retry exact obligations. The final decision uses their actual membership, not a series of cached boolean answers.
   * Legacy question registrations are retained for the isolated scope contract tests; production retirement uses receipts.
   */
  retryUnsettledMemory(): boolean {
    if (this.#checkingMemory) return true;
    this.#checkingMemory = true;
    try {
      for (const receipt of [...this.#retirements.keys()]) this.#tryRetirement(receipt);
    } finally {
      this.#checkingMemory = false;
    }
    // Compatibility for isolated legacy question fixtures. No production producer registers a question.
    const before = new Set(this.#questions);
    let unconfirmed = false;
    for (const entry of before) {
      try {
        if (entry.ask()) unconfirmed = true;
      } catch (error) {
        unconfirmed = true;
        try {
          console.error('Open: the question whether memory is confirmed freed failed', error);
        } catch {
          // The refusal stands.
        }
      }
    }
    return unconfirmed || this.#retirements.size > 0 || [...this.#questions].some((entry) => !before.has(entry));
  }

  /** Heavy custody and unsettled physical backing both forbid independent producers. */
  memoryUnconfirmed(): boolean {
    const debt = this.retryUnsettledMemory();
    return debt || this.#heavy.size > 0;
  }
}

export function createOpenPhysicalScope(): OpenPhysicalScope {
  return new OpenPhysicalScope();
}

/** What the app's provider uses: one per page, the scope of the one editor. A lane made without it has a scope of its own. */
const appScope: OpenPhysicalScope = createOpenPhysicalScope();

export const openPhysicalScope = (): OpenPhysicalScope => appScope;

/**
 * What the rest of the app may know of the page without being able to take it: whether it is held, whether a write is admitted, a
 * refusal to announce, a question to register. The custody and topology mutators (`hold`, `startDecoding`, `release`, `delegate`,
 * `beginTopology`, `endTopology`) are not on it, so a hook or a component that asks cannot take or give back the page; only the Open
 * lane and the editor authority, which are handed the whole scope, can.
 *
 * The release phase (`beginRelease`, `runRelease`) is on it because every module that runs a release callback must say so, but it can
 * only DENY: an opener that never closes would refuse owner writes for good, so a census pins who calls `beginRelease` (the Store's
 * per-dispatch phase and the scope itself); everything else uses `runRelease`, which closes in a `finally`.
 */
export type PageView = Pick<
  OpenPhysicalScope,
  | 'holdsPage'
  | 'watchIdle'
  | 'runningResult'
  | 'holdHeavy'
  | 'heavyHeld'
  | 'operationHeld'
  | 'admitsWrites'
  | 'releaseExecuting'
  | 'watchReleaseEnd'
  | 'beginRelease'
  | 'runRelease'
  | 'topologyHeld'
  | 'announceRefusal'
  | 'retire'
  | 'retirementStarted'
  | 'noteBacking'
  | 'claimFreshBacking'
  | 'retryUnsettledMemory'
  | 'hasUnsettledMemory'
  | 'hasOtherRetirements'
  | 'memoryUnconfirmed'
  | 'observe'
  | 'decoding'
  | 'hasHold'
>;

export const pageView = (): PageView => appScope;

/** Factory-only port: a closure issued by another scope cannot authorize work. */
export const beginHeavyResource = (owner: HeavyRelease): HeavyResource | null =>
  beginOwnedHeavyResource(appScope, owner);
/** Lower factory gate: a structural fake or revoked child authorizes nothing. */
export const isCurrentHeavyResource = (resource: HeavyResource): boolean =>
  isOwnedHeavyResourceCurrent(appScope, resource);

/**
 * Test cleanup: a test that left a decode pending must not make the next test's provider refuse. The registered questions are the
 * app's own (a module registers its question when it loads), so they stay. Production code never calls it; a contract test pins
 * that, and it takes the scope it clears so a test that made its own clears only that one.
 */
export function resetOpenPhysicalScopeForTests(scope: OpenPhysicalScope = appScope): void {
  clearScope(scope);
}

/**
 * Runs `fn` as the publication of whichever custody is decoding on the scope right now, or plainly when none is. Only a test uses it:
 * a test that needs a change to land during a decode, to see that the code under test protects itself, has no token and must not
 * have one, since no scope shows its keys. Production code reaches a delegation only through a claim's or a custody's `runAsOwner`,
 * and a contract test pins that nothing outside the tests imports this.
 */
export function runAsDecodingOwnerForTests<T>(fn: () => T, scope: OpenPhysicalScope = appScope): T {
  return delegateAsDecoder(scope, fn);
}
