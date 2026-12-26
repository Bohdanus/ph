/**
 * Speculative scope for temporary raster work. Uses the workspace ledger as its only budget.
 *
 * The producer must await all work and register each allocation's disposer immediately after
 * acquiring it. Results must not retain scoped resources. Persistent outputs need their own
 * retained ownership before this scope ends. Disposers must resolve only after the resource
 * has drained, including worker or GPU work where observable.
 */
import type { ReservingLedger, Refusal } from './workspace-holder-lease.ts';
import { reserveForHolder } from './workspace-holder-lease.ts';

export type TemporaryWorkScope = Readonly<{
  signal: AbortSignal;
  defer(dispose: () => void | Promise<void>): void;
}>;

export type TemporaryWorkOutcome<T> =
  | Readonly<{ status: 'completed'; value: T }>
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{ status: 'failed'; error: unknown }>
  | Readonly<{ status: 'drain-uncertain'; errors: readonly unknown[] }>;

export type TemporaryWork<T> = Readonly<{
  done: Promise<TemporaryWorkOutcome<T>>;
  cancel(): void;
  /**
   * Only call after independently confirming that all resources have drained.
   * A failed disposer may have had a partial effect, so it is never retried here.
   */
  confirmExternalDrain(): void;
}>;

/**
 * Reserve the entire incremental peak before invoking work. Cancellation invalidates the result
 * immediately and signals the producer, while the reservation remains charged through cleanup.
 * This scope accounts only for temporary allocations and never adopts a document raster.
 */
export function startTemporaryWork<T>(
  ledger: ReservingLedger,
  peakBytes: number,
  work: (scope: TemporaryWorkScope) => T | Promise<T>
): Readonly<{ ok: true; task: TemporaryWork<T> }> | Refusal {
  const grant = reserveForHolder(ledger, 0, peakBytes);
  if (!grant.ok) return grant;
  const pending = grant.pending;
  const controller = new AbortController();
  const disposers: Array<() => void | Promise<void>> = [];
  let accepting = true;
  let finished = false;
  let uncertain = false;

  const scope: TemporaryWorkScope = Object.freeze({
    signal: controller.signal,
    defer(dispose: () => void | Promise<void>) {
      if (!accepting) throw new Error('temporary work has finished producing resources');
      disposers.push(dispose);
    },
  });

  // Start on a microtask so the caller receives the cancellation capability first.
  const done = Promise.resolve().then(async (): Promise<TemporaryWorkOutcome<T>> => {
    let outcome: TemporaryWorkOutcome<T>;
    try {
      if (controller.signal.aborted) outcome = { status: 'cancelled' };
      else {
        const value = await work(scope);
        outcome = controller.signal.aborted ? { status: 'cancelled' } : { status: 'completed', value };
      }
    } catch (error) {
      outcome = controller.signal.aborted ? { status: 'cancelled' } : { status: 'failed', error };
    }
    accepting = false;
    const errors: unknown[] = [];
    while (disposers.length) {
      const dispose = disposers.pop()!;
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    finished = true;
    if (errors.length) {
      uncertain = true;
      return { status: 'drain-uncertain', errors };
    }
    if (pending.state === 'cancelled') pending.drain();
    else pending.fail();
    // Cancellation may arrive while asynchronous disposers are running.
    return controller.signal.aborted ? { status: 'cancelled' } : outcome;
  });

  return {
    ok: true,
    task: Object.freeze({
      done,
      cancel() {
        if (finished || controller.signal.aborted) return;
        pending.cancel();
        controller.abort();
      },
      confirmExternalDrain() {
        if (!finished || !uncertain) throw new Error('no uncertain drain to confirm');
        if (pending.state === 'cancelled') pending.drain();
        else pending.fail();
        uncertain = false;
      },
    }),
  };
}
