/**
 * PEWORK-1651: one writer of the single recovery slot.
 *
 * Every editor tab of this origin shares one stored copy (see `autosave-storage.ts`). Two tabs that both write it replace
 * each other's checkpoints, and a tab that offers the slot at start-up can offer, and then delete, the live copy of a tab
 * that is still working. The browser already has the authority that fits: a Web Lock is exclusive across the tabs of an
 * origin (and not across profiles), it is released when its holder's page goes away (an orderly close, a reload or a
 * crash), and it needs no heartbeat, so nothing here depends on a clock.
 *
 * A tab takes the lock by a blocking request, so a tab that cannot have it yet simply queues behind the owner and is
 * granted it when the owner lets go. That is not a takeover: nothing is ever taken from a holder. While queued the tab
 * is `waiting`: it must neither read the slot to offer it, nor encode, write or delete anything in it.
 *
 * Where Web Locks are missing or refuse the request there is no proof of ownership, and no fallback that pretends
 * otherwise: the state is `unsupported`, which never grants a write.
 */

/** The name of the lock: one per origin, so one writer of the one slot. */
export const AUTOSAVE_SLOT_LOCK_NAME = 'ph-autosave-recovery-slot';

export type SlotOwnershipState =
  /** No Web Locks, or the request was refused: ownership can never be proven. */
  | 'unsupported'
  /** Queued behind the tab that owns the slot. */
  | 'waiting'
  /** This tab holds the lock and is the one writer of the slot. */
  | 'owner'
  /** Given back, or never granted because it was given back while waiting. */
  | 'released';

export interface SlotOwnership {
  state(): SlotOwnershipState;
  /**
   * Settles once ownership is decided: `true` when this tab owns the slot, `false` when it never will (unsupported,
   * refused, or released before it was granted). Never rejects.
   */
  readonly decided: Promise<boolean>;
  /** Called on every change of `state()`, after it changed. Returns the way to stop listening. */
  subscribe(listener: (state: SlotOwnershipState) => void): () => void;
  /**
   * Gives the ownership back (or leaves the queue). Idempotent. The caller is responsible for calling it only when its
   * own outstanding operations on the slot have ended: the lock is the proof that they are the only ones.
   */
  release(): void;
}

function webLocks(): LockManager | undefined {
  try {
    if (typeof navigator === 'undefined') return undefined;
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    return locks && typeof locks.request === 'function' ? locks : undefined;
  } catch {
    // A getter that throws (a sandboxed frame) is a refusal as well.
    return undefined;
  }
}

export function claimSlotOwnership(): SlotOwnership {
  const listeners = new Set<(state: SlotOwnershipState) => void>();
  let state: SlotOwnershipState = 'waiting';
  let settle: (owned: boolean) => void = () => undefined;
  const decided = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  const change = (next: SlotOwnershipState) => {
    if (state === next) return;
    state = next;
    for (const listener of [...listeners]) listener(next);
  };

  const ownership: SlotOwnership = {
    state: () => state,
    decided,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    release: () => undefined,
  };

  const locks = webLocks();
  if (!locks) {
    state = 'unsupported';
    settle(false);
    return ownership;
  }

  const abort = new AbortController();
  let giveBack: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    giveBack = resolve;
  });
  ownership.release = () => {
    if (state === 'released') return;
    const wasWaiting = state === 'waiting';
    if (state === 'waiting' || state === 'owner') change('released');
    // Leaving the queue before the grant: the request rejects with an AbortError, after the state is 'released'.
    if (wasWaiting) abort.abort();
    giveBack();
    settle(false);
  };

  try {
    void locks
      .request(AUTOSAVE_SLOT_LOCK_NAME, { mode: 'exclusive', signal: abort.signal }, () => {
        // Granted after it was given back (the grant and the release crossed): hand it straight on.
        if (state !== 'waiting') return undefined;
        change('owner');
        settle(true);
        return held;
      })
      .catch(() => {
        if (state !== 'waiting') return;
        // A refused request (an opaque origin, a sandboxed frame) proves nothing: no fallback. Leaving the queue sets
        // 'released' before it aborts, so an abort never gets here.
        change('unsupported');
        settle(false);
      });
  } catch {
    // `request` throwing synchronously is a refusal as well.
    change('unsupported');
    settle(false);
  }
  return ownership;
}
