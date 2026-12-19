import { describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../architecture-workspace-memory-ledger.ts';
import { startTemporaryWork } from '../temporary-work-scope.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('temporary raster work scope', () => {
  it('refuses before invoking work when the shared ledger cannot fit the peak', () => {
    const ledger = new WorkspaceMemoryLedger(99);
    const work = vi.fn();
    expect(startTemporaryWork(ledger, 100, work)).toMatchObject({ ok: false, code: 'over-budget' });
    expect(work).not.toHaveBeenCalled();
    expect(ledger.snapshot().availableBytes).toBe(99);
  });

  it('keeps cancelled work charged until the producer and its cleanup have both drained', async () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const entered = deferred();
    const producer = deferred();
    const cleanupEntered = deferred();
    const cleanup = deferred();
    const started = startTemporaryWork(ledger, 100, async (scope) => {
      scope.defer(async () => {
        cleanupEntered.resolve();
        await cleanup.promise;
      });
      entered.resolve();
      await producer.promise;
      return 'late pixels';
    });
    if (!started.ok) throw new Error('expected grant');
    await entered.promise;
    started.task.cancel();
    expect(ledger.snapshot()).toMatchObject({ availableBytes: 0, cancelledBytes: 100 });
    producer.resolve();
    await cleanupEntered.promise;
    expect(ledger.snapshot().availableBytes).toBe(0);
    cleanup.resolve();
    await expect(started.task.done).resolves.toEqual({ status: 'cancelled' });
    expect(ledger.snapshot()).toMatchObject({ availableBytes: 100, openReservations: 0 });
  });

  it('unwinds in reverse order after partial failure', async () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const order: number[] = [];
    const failure = new Error('allocation failed');
    const started = startTemporaryWork(ledger, 100, (scope) => {
      scope.defer(() => { order.push(1); });
      scope.defer(() => { order.push(2); });
      throw failure;
    });
    if (!started.ok) throw new Error('expected grant');
    await expect(started.task.done).resolves.toEqual({ status: 'failed', error: failure });
    expect(order).toEqual([2, 1]);
    expect(ledger.snapshot().availableBytes).toBe(100);
  });

  it('retains the charge after uncertain disposal until explicitly confirmed drained', async () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const failure = new Error('worker did not acknowledge disposal');
    const started = startTemporaryWork(ledger, 100, (scope) => {
      scope.defer(() => { throw failure; });
      return 1;
    });
    if (!started.ok) throw new Error('expected grant');
    await expect(started.task.done).resolves.toEqual({ status: 'drain-uncertain', errors: [failure] });
    expect(ledger.snapshot().availableBytes).toBe(0);
    started.task.confirmExternalDrain();
    expect(ledger.snapshot().availableBytes).toBe(100);
    expect(() => started.task.confirmExternalDrain()).toThrow();
  });

  it('cancels before starting without invoking the producer', async () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const work = vi.fn();
    const started = startTemporaryWork(ledger, 100, work);
    if (!started.ok) throw new Error('expected grant');
    started.task.cancel();
    await expect(started.task.done).resolves.toEqual({ status: 'cancelled' });
    expect(work).not.toHaveBeenCalled();
    expect(ledger.snapshot().availableBytes).toBe(100);
  });
});
