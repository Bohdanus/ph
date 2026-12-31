import type { EditorOperation } from './editor-authority.ts';

/** What the wait needs of a command's operation: it asks whether it still waits, is told when it is ready, and releases itself. */
type WaitedOperation = Pick<EditorOperation, 'isHeld' | 'pending' | 'whenReady' | 'release'>;

/**
 * How the wait of a command for the page ended (PEWORK-1672, PEMSG-10964, PEMSG-11124):
 *  - `ready`: the page is held for the command and nothing earlier remains; it may begin.
 *  - `debt`: unsettled memory stayed owed after the earlier holder let go; the command ends truthfully and keeps the debt.
 *  - `ended`: the operation was released by someone else, or the page was reset or the Store unmounted: nothing is held.
 *  - `cancelled`: the user cancelled the wait.
 *  - `deadline`: the wait was not over in time, or it was over after the time had passed.
 * `cancelled` and `deadline` have released the operation, and only it: the earlier holder is never touched, aborted or credited.
 */
export type OperationWaitEnd = 'ready' | 'debt' | 'ended' | 'cancelled' | 'deadline';

/** An engineering default: the owner chose "Cancel plus a bounded deadline" and gave no number (PEMSG-11124). */
export const OPERATION_WAIT_DEADLINE_MS = 30_000;

export type OperationWaitOptions = Readonly<{
  /** The waiting budget, from the moment the command was admitted. */
  deadlineMs?: number;
  /** A monotonic clock in milliseconds. */
  now?: () => number;
  /** Runs `fn` once after `ms` and returns what stops it. It is the only timer, and it is never restarted. */
  schedule?: (ms: number, fn: () => void) => () => void;
}>;

export type OperationWait = Readonly<{
  /** Settles once, with how the wait ended. Never rejects. */
  end: Promise<OperationWaitEnd>;
  /** Cancels the wait if it is still waiting for the earlier holder; otherwise it does nothing. */
  cancel(): void;
}>;

const monotonicNow = () => performance.now();
const timeout = (ms: number, fn: () => void) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

/**
 * Waits for an operation that may be pending behind an optional holder, for one budget measured once from now. It is not a queue and
 * not a retry: one deadline timer, never reset by a late notice, stopped as soon as the wait is over; a notice that comes after the
 * wait was ended by cancel or deadline changes nothing, so an old signal never resumes the command. Cancel and the deadline end only
 * the waiting command's own operation (the earlier holder keeps working and releases its own custody normally), so a fresh command
 * may succeed once it has settled. The deadline is judged again where the command would begin: a `ready` notice that arrives after
 * the budget has gone is a `deadline`, because no new native work may start past it.
 */
export function waitForOperation(held: WaitedOperation, options: OperationWaitOptions = {}): OperationWait {
  const now = options.now ?? monotonicNow;
  const schedule = options.schedule ?? timeout;
  const budget = options.deadlineMs ?? OPERATION_WAIT_DEADLINE_MS;
  const deadlineAt = now() + budget;

  let over = false;
  let stopTimer: (() => void) | null = null;
  let finish!: (end: OperationWaitEnd) => void;
  const end = new Promise<OperationWaitEnd>((resolve) => {
    finish = resolve;
  });

  const conclude = (how: OperationWaitEnd) => {
    if (over) return;
    over = true;
    stopTimer?.();
    stopTimer = null;
    if (how === 'cancelled' || how === 'deadline') held.release();
    finish(how);
  };

  held.whenReady((outcome) => {
    // Judged where the command would begin: past the budget nothing new starts, and a debt or an end is told as it is.
    conclude(outcome === 'ready' && now() >= deadlineAt ? 'deadline' : outcome);
  });

  if (!over && held.isHeld()) {
    // Only an operation that still waits has a budget to spend. One that was already promoted is told from a microtask and is on its
    // way to `ready`, `debt` or `ended`; it is not interrupted by a timer.
    if (held.pending()) {
      stopTimer = schedule(budget, () => {
        stopTimer = null;
        // The page let go in the meantime and the notice has not been delivered (a release callback was running): it began.
        if (!held.pending()) return;
        conclude('deadline');
      });
    }
  }

  return Object.freeze({
    end,
    cancel() {
      // After the earlier holder has let go the command is no longer waiting for it: it is promoted, and past cancelling here.
      if (!over && held.pending()) conclude('cancelled');
    },
  });
}
