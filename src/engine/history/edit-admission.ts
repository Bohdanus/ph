/**
 * Asynchronous edit admission (PH-03, PEWORK-84).
 *
 * WHAT IT IS FOR. A paint-like gesture ends at pointer-up, but a result that is computed off the
 * main thread (a worker, a tile engine) is not ready then. Between pointer-up and the one history
 * append the edit is a PENDING OPERATION, and this module is the state machine that owns it:
 *
 *   preview ──▶ prepared ──▶ (acknowledging) ──▶ committing ──▶ committed
 *      └───────────┴──────────────┴─────────────────────────────▶ aborted
 *
 * - `preview`: the operation exists and may publish previews, each one only while the document it
 *   began on is still the live one.
 * - `prepared`: the final result exists in memory. It is NOT recoverable and NOT saved; nothing
 *   refers to it yet (`ph-history-admission.md`, rule 5).
 * - `acknowledging`: the consumer is making the result recoverable (`commit`'s `acknowledge`). This
 *   can take time, so it is cancellable like `preview`.
 * - `committing`: the short synchronous boundary in which `append` runs. It cannot be interrupted:
 *   JavaScript runs it to the end, and an `abort` that arrives inside it is refused.
 * - `committed` / `aborted`: terminal. Each is reached once, runs `onSettled` once and frees the
 *   operation, whatever path got there.
 *
 * THE RULES IT ENFORCES.
 * 1. At most one `append` per operation. `commit` is idempotent: a second call, a late duplicate
 *    reply, or a call after settlement returns the first outcome and appends nothing.
 * 2. Identity is rechecked before EVERY publication (each preview, the move to `prepared`, and the
 *    final append) against the live identity the host reports. A document swap, a new history
 *    state, another layer, a selection edit, a different source composite or a different algorithm
 *    version makes the operation stale: it aborts, publishes nothing, and `onAbort` rolls back what
 *    the consumer staged.
 * 3. An aborted operation never publishes. A late preview or a late commit for it returns `false`
 *    or its first outcome, and its callbacks are not called.
 * 4. A session owns its operations. Disposing one `EditAdmission` (an old provider tearing down)
 *    aborts only its own operations, never a newer session's. A session has one pending operation:
 *    beginning another supersedes the first.
 * 5. `committed` says how durable the result is, and no more. `durability: 'memory'` means the
 *    append ran with nothing made recoverable; `'recoverable'` means `acknowledge` confirmed the
 *    content survives a crash. This module never reports "saved": persistent checkpointing belongs
 *    to PH-10/11, and memory completion must not be read as crash persistence.
 *
 * WHAT IT DOES NOT DO. It writes no pixels and keeps no history: the consumer's `append` goes
 * through the existing history authority (`dispatchAction`), and its previews through the existing
 * preview writer. It does not decide what "the same document" means: the host reports an
 * `EditIdentity` and this module compares it.
 */

/**
 * Everything an edit depends on that can change under it. Revisions are opaque: equal means "the
 * same", and the host decides what moves them. Compared field by field with `Object.is`.
 */
export type EditIdentity = Readonly<{
  /** The document session. A replaced document has a new one. */
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  /** The history cursor the edit began on: an undo, redo or new entry moves it. */
  historyIndex: number;
  layerId: string;
  /** Moves whenever the layer's pixels, placement, lock or visibility inputs change. */
  layerRevision: string | number;
  /** Moves whenever any selection changes. */
  selectionRevision: string | number;
  /** The version of the algorithm that computes the result. */
  algorithmVersion: number;
  /** A frozen source composite's revision and transforms, for an edit that samples other layers. */
  sourceRevision?: string | number;
}>;

const IDENTITY_KEYS = [
  'documentId',
  'documentRevision',
  'branchRevision',
  'historyIndex',
  'layerId',
  'layerRevision',
  'selectionRevision',
  'algorithmVersion',
  'sourceRevision',
] as const satisfies readonly (keyof EditIdentity)[];

/** Whether two identities describe the same editing state. */
export const sameEditIdentity = (a: EditIdentity, b: EditIdentity): boolean =>
  IDENTITY_KEYS.every((key) => Object.is(a[key], b[key]));

export type EditAbortReason =
  /** The live identity no longer matches the one the operation began on. */
  | 'stale'
  /** The host refused the write (a locked or hidden layer, a read-only document). */
  | 'refused'
  /** The user or the tool cancelled it: Cancel, a tool switch, a keyboard shortcut. */
  | 'cancelled'
  /** A newer operation began in the same session. */
  | 'superseded'
  /** The owning session was disposed: unmount, provider teardown, document replacement. */
  | 'session-disposed'
  /** `acknowledge` said the content could not be made recoverable, or failed. */
  | 'unrecoverable'
  /** A callback threw: the preview writer, the final `append`, or a call out of order. */
  | 'failed';

export type EditDurability = 'memory' | 'recoverable';

export type EditOutcome =
  | Readonly<{ status: 'committed'; operationId: number; durability: EditDurability }>
  | Readonly<{ status: 'aborted'; operationId: number; reason: EditAbortReason; error?: unknown }>;

export type EditOperationState = 'preview' | 'prepared' | 'acknowledging' | 'committing' | 'committed' | 'aborted';

export type EditAdmissionHost = Readonly<{
  /** The identity of the live editing state. May throw when the store is gone: that is stale. */
  readIdentity: () => EditIdentity;
  /** A reason the write is refused right now for this identity, or `null`. */
  refusal?: (identity: EditIdentity) => EditAbortReason | null;
}>;

export type EditOperationCallbacks = Readonly<{
  /** Roll back whatever the consumer staged. Called once, only on abort, before `onSettled`. */
  onAbort?: (reason: EditAbortReason) => void;
  /** Called once on any terminal outcome: release references, previews and the ownership claim. */
  onSettled?: (outcome: EditOutcome) => void;
}>;

export type EditCommitOptions = Readonly<{
  /**
   * Makes the prepared result recoverable. Resolves `true` when it survives a crash; `false` or a
   * rejection aborts the operation with `unrecoverable` and nothing is appended. Cancellable: an
   * abort that arrives while it is pending wins, and a late answer is ignored.
   */
  acknowledge?: () => boolean | Promise<boolean>;
}>;

export type EditOperation = Readonly<{
  id: number;
  sessionId: string;
  /** The identity the operation began on. */
  identity: EditIdentity;
  state: () => EditOperationState;
  /** Whether it is live and its identity still matches. Does not abort. */
  isCurrent: () => boolean;
  /** Publish one preview if still current. Returns whether `publish` ran. */
  preview: (publish: () => void) => boolean;
  /** The final result is in memory. Only from `preview`. Returns whether the move happened. */
  prepare: () => boolean;
  /** Append once. Idempotent: every call returns the same settled outcome. */
  commit: (append: () => void, options?: EditCommitOptions) => Promise<EditOutcome>;
  /** Cancel. Returns false when already terminal or inside the append boundary. */
  abort: (reason?: EditAbortReason) => boolean;
  /** Settles with the one outcome, whatever path produced it. */
  outcome: Promise<EditOutcome>;
}>;

let nextOperationId = 1;
let nextSessionNumber = 1;

const isTerminal = (state: EditOperationState): boolean => state === 'committed' || state === 'aborted';

class Operation implements EditOperation {
  readonly id = nextOperationId++;
  readonly outcome: Promise<EditOutcome>;
  private current: EditOperationState = 'preview';
  private settled: EditOutcome | null = null;
  private resolveOutcome!: (outcome: EditOutcome) => void;
  private commitResult: Promise<EditOutcome> | null = null;
  private acknowledged = false;

  readonly sessionId: string;
  readonly identity: EditIdentity;
  private readonly host: EditAdmissionHost;
  private readonly callbacks: EditOperationCallbacks;
  private readonly release: (operation: Operation) => void;

  constructor(
    sessionId: string,
    identity: EditIdentity,
    host: EditAdmissionHost,
    callbacks: EditOperationCallbacks,
    release: (operation: Operation) => void
  ) {
    this.sessionId = sessionId;
    this.identity = identity;
    this.host = host;
    this.callbacks = callbacks;
    this.release = release;
    this.outcome = new Promise<EditOutcome>((resolve) => {
      this.resolveOutcome = resolve;
    });
  }

  state = (): EditOperationState => this.current;

  /** The live identity, or `null` when the host cannot report one. */
  private live(): EditIdentity | null {
    try {
      return this.host.readIdentity();
    } catch {
      return null;
    }
  }

  /**
   * Aborts and answers `false` when the operation can no longer publish: stale identity, or a
   * refusal from the host. Does nothing and answers `true` when it still can.
   */
  private checkCurrent(): boolean {
    if (isTerminal(this.current)) return false;
    const live = this.live();
    if (!live || !sameEditIdentity(this.identity, live)) {
      this.abort('stale');
      return false;
    }
    let refusal: EditAbortReason | null;
    try {
      refusal = this.host.refusal?.(live) ?? null;
    } catch {
      refusal = 'failed';
    }
    if (refusal) {
      this.abort(refusal);
      return false;
    }
    return true;
  }

  isCurrent = (): boolean => {
    if (isTerminal(this.current)) return false;
    const live = this.live();
    if (!live || !sameEditIdentity(this.identity, live)) return false;
    try {
      return (this.host.refusal?.(live) ?? null) === null;
    } catch {
      return false;
    }
  };

  preview = (publish: () => void): boolean => {
    if (this.current !== 'preview') return false;
    if (!this.checkCurrent()) return false;
    try {
      publish();
    } catch (error) {
      this.abort('failed', error);
      return false;
    }
    return true;
  };

  prepare = (): boolean => {
    if (this.current !== 'preview') return false;
    if (!this.checkCurrent()) return false;
    this.current = 'prepared';
    return true;
  };

  commit = (append: () => void, options: EditCommitOptions = {}): Promise<EditOutcome> => {
    // Idempotent: a duplicate reply, or a call after settlement, gets the first outcome and runs
    // nothing. Checked before the state, so a second commit during `acknowledging` also lands here.
    if (this.commitResult) return this.commitResult;
    if (this.settled) return this.outcome;
    if (this.current !== 'prepared') {
      this.abort('failed', new Error(`commit from state "${this.current}"; prepare() first`));
      return this.outcome;
    }
    this.commitResult = this.runCommit(append, options);
    return this.commitResult;
  };

  private async runCommit(append: () => void, options: EditCommitOptions): Promise<EditOutcome> {
    if (!this.checkCurrent()) return this.outcome;

    const { acknowledge } = options;
    if (acknowledge) {
      this.current = 'acknowledging';
      let confirmed: boolean;
      try {
        confirmed = (await acknowledge()) === true;
      } catch (error) {
        this.abort('unrecoverable', error);
        return this.outcome;
      }
      // An abort during the wait won, and its outcome is the answer; a late `true` changes nothing.
      if (this.current !== 'acknowledging') return this.outcome;
      if (!confirmed) {
        this.abort('unrecoverable');
        return this.outcome;
      }
      this.acknowledged = true;
      // The identity may have moved while the content was being made recoverable.
      if (!this.checkCurrent()) return this.outcome;
    }

    // The atomic boundary: synchronous from here to `committed`, so nothing can interleave. An
    // `abort` called from inside `append` (a dispatch that re-enters) is refused by the state.
    this.current = 'committing';
    try {
      append();
    } catch (error) {
      this.terminate('failed', error);
      return this.outcome;
    }
    this.settle({
      status: 'committed',
      operationId: this.id,
      durability: this.acknowledged ? 'recoverable' : 'memory',
    });
    return this.outcome;
  }

  abort = (reason: EditAbortReason = 'cancelled', error?: unknown): boolean => {
    // Inside the append boundary nothing may interrupt: the append either completes or throws.
    if (isTerminal(this.current) || this.current === 'committing') return false;
    return this.terminate(reason, error);
  };

  /** Ends the operation as aborted from any non-terminal state. */
  private terminate(reason: EditAbortReason, error?: unknown): boolean {
    if (isTerminal(this.current)) return false;
    // State first: the callbacks below may re-enter, and must see a terminal operation.
    this.current = 'aborted';
    try {
      this.callbacks.onAbort?.(reason);
    } catch {
      // A rollback that throws must not stop the settlement or an `abortAll` loop. The outcome
      // already says it was aborted; there is nothing further the operation can do.
    }
    this.settle({
      status: 'aborted',
      operationId: this.id,
      reason,
      ...(error === undefined ? {} : { error }),
    });
    return true;
  }

  private settle(outcome: EditOutcome): void {
    if (this.settled) return;
    this.settled = outcome;
    this.current = outcome.status;
    this.release(this);
    try {
      this.callbacks.onSettled?.(outcome);
    } catch {
      // Same as `onAbort`: settlement is already complete.
    }
    this.resolveOutcome(outcome);
  }
}

/**
 * One session's admission. A provider creates one when it mounts and disposes it when it goes.
 * Operations of different sessions never affect each other.
 */
export class EditAdmission {
  readonly sessionId: string;
  private readonly host: EditAdmissionHost;
  private readonly operations = new Set<Operation>();
  private disposed = false;

  constructor(host: EditAdmissionHost, sessionId: string = `edit-session-${nextSessionNumber++}`) {
    this.host = host;
    this.sessionId = sessionId;
  }

  /** How many operations of this session are not yet settled. Zero means nothing is held. */
  get pendingCount(): number {
    return this.operations.size;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Begin an operation on the live identity. Supersedes this session's pending operation, if any.
   * Returns `null` after `dispose`, or when the host cannot report an identity.
   */
  begin(callbacks: EditOperationCallbacks = {}): EditOperation | null {
    if (this.disposed) return null;
    let identity: EditIdentity;
    try {
      identity = this.host.readIdentity();
    } catch {
      return null;
    }
    this.abortAll('superseded');
    const operation = new Operation(this.sessionId, identity, this.host, callbacks, (settled) =>
      this.operations.delete(settled)
    );
    this.operations.add(operation);
    return operation;
  }

  /** Abort every pending operation of this session. Returns how many it aborted. */
  abortAll(reason: EditAbortReason = 'cancelled'): number {
    let aborted = 0;
    for (const operation of [...this.operations]) if (operation.abort(reason)) aborted++;
    return aborted;
  }

  /** The provider is going away: abort its operations, and refuse to begin any more. */
  dispose(): void {
    this.disposed = true;
    this.abortAll('session-disposed');
  }
}
