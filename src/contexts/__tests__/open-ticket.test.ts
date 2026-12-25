import { describe, expect, it, vi } from 'vitest';

import { Reservation, WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  acquireHolder,
  reserveForHolder,
  reserveForHolderWithScratch,
} from '../../engine/memory/workspace-holder-lease.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { createOpenTicket } from '../open-ticket.ts';

const BYTES = 10 * 10 * 4;

function fakeBitmap(): ImageBitmap {
  return { width: 10, height: 10, close: () => undefined } as unknown as ImageBitmap;
}

function setup() {
  const ledger = new WorkspaceMemoryLedger(10_000);
  const registry = new AssetRegistry();
  const open = () => {
    const reserved = reserveForHolder(ledger, BYTES, 0);
    if (!reserved.ok) throw new Error('reserve refused');
    return createOpenTicket(reserved.pending, registry);
  };
  return { ledger, registry, open };
}

describe('open ticket', () => {
  it('adopt then dispose returns the charge', () => {
    const { ledger, registry, open } = setup();
    const ticket = open();
    expect(ticket.adopt('doc', fakeBitmap(), 10, 10)).toEqual({ ok: true });
    expect(ticket.state).toBe('adopted');
    expect(ledger.snapshot().liveBytes).toBe(BYTES);
    registry.disposeDocument('doc');
    expect(ledger.snapshot().liveBytes).toBe(0);
    registry.disposeDocument('doc');
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('counts a bitmap shared by two documents once and frees it at the last dispose', () => {
    const { ledger, registry, open } = setup();
    const bitmap = fakeBitmap();
    expect(open().adopt('a', bitmap, 10, 10).ok).toBe(true);
    expect(open().adopt('b', bitmap, 10, 10).ok).toBe(true);
    expect(ledger.snapshot().liveBytes).toBe(BYTES);
    registry.disposeDocument('a');
    expect(ledger.snapshot().liveBytes).toBe(BYTES);
    registry.disposeDocument('b');
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('fail before adopt returns everything', () => {
    const { ledger, open } = setup();
    const ticket = open();
    expect(ledger.snapshot().openReservations).toBe(1);
    ticket.fail();
    expect(ticket.state).toBe('failed');
    const snap = ledger.snapshot();
    expect(snap.openReservations).toBe(0);
    expect(snap.availableBytes).toBe(snap.budgetBytes);
  });

  it('cancel keeps the bytes charged until decodeSettled', () => {
    const { ledger, open } = setup();
    const ticket = open();
    ticket.decodeSettled();
    expect(ticket.state).toBe('pending');
    ticket.cancel();
    expect(ticket.state).toBe('cancelled');
    expect(ledger.snapshot().cancelledBytes).toBeGreaterThan(0);
    ticket.decodeSettled();
    expect(ticket.state).toBe('drained');
    const snap = ledger.snapshot();
    expect(snap.cancelledBytes).toBe(0);
    expect(snap.availableBytes).toBe(snap.budgetBytes);
  });

  it('refuses adopt after cancel without charging the bitmap', () => {
    const { ledger, registry, open } = setup();
    const ticket = open();
    ticket.cancel();
    const result = ticket.adopt('doc', fakeBitmap(), 10, 10);
    expect(result.ok).toBe(false);
    expect(ledger.snapshot().liveBytes).toBe(0);
    expect(ledger.snapshot().liveAllocations).toBe(0);
    registry.disposeDocument('doc');
    ticket.decodeSettled();
    expect(ledger.snapshot().availableBytes).toBe(ledger.snapshot().budgetBytes);
  });

  it('refuses a decoded size that differs from the reservation and holds it until the caller fails it', () => {
    const { ledger, open } = setup();
    const ticket = open();
    const result = ticket.adopt('doc', fakeBitmap(), 20, 20);
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ticket.state).toBe('pending');
    expect(ledger.snapshot().availableBytes).toBe(ledger.snapshot().budgetBytes - BYTES);
    ticket.fail();
    const snap = ledger.snapshot();
    expect(snap.liveBytes).toBe(0);
    expect(snap.openReservations).toBe(0);
    expect(snap.availableBytes).toBe(snap.budgetBytes);
  });

  it('adopt into an already disposed document releases immediately', () => {
    const { ledger, registry, open } = setup();
    registry.disposeDocument('doc');
    expect(open().adopt('doc', fakeBitmap(), 10, 10).ok).toBe(true);
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('cancel, fail and a second adopt after a successful adopt leave the charge untouched and never throw', () => {
    const { ledger, registry, open } = setup();
    const ticket = open();
    expect(ticket.adopt('doc', fakeBitmap(), 10, 10).ok).toBe(true);
    expect(() => {
      ticket.cancel();
      ticket.fail();
      ticket.decodeSettled();
    }).not.toThrow();
    expect(ticket.state).toBe('adopted');
    expect(ledger.snapshot().liveBytes).toBe(BYTES);
    const again = ticket.adopt('doc', fakeBitmap(), 10, 10);
    expect(again).toMatchObject({ ok: false, code: 'settled' });
    expect(ledger.snapshot().liveBytes).toBe(BYTES);
    registry.disposeDocument('doc');
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('terminal calls after fail or drain never throw and do not charge', () => {
    const { ledger, open } = setup();
    const failed = open();
    failed.fail();
    expect(() => {
      failed.fail();
      failed.cancel();
      failed.decodeSettled();
    }).not.toThrow();
    expect(failed.adopt('doc', fakeBitmap(), 10, 10)).toMatchObject({ ok: false, code: 'settled' });
    const drained = open();
    drained.cancel();
    drained.decodeSettled();
    expect(() => {
      drained.fail();
      drained.cancel();
      drained.decodeSettled();
    }).not.toThrow();
    expect(drained.adopt('doc', fakeBitmap(), 10, 10).ok).toBe(false);
    expect(ledger.snapshot().liveBytes).toBe(0);
    expect(ledger.snapshot().availableBytes).toBe(ledger.snapshot().budgetBytes);
  });

  it('a ledger-side size mismatch against a live identity of another size keeps the reservation for the caller', () => {
    const { ledger, registry, open } = setup();
    const bitmap = { width: 20, height: 20, close: () => undefined } as unknown as ImageBitmap;
    const other = reserveForHolder(ledger, 4 * 100 * 4, 0);
    if (!other.ok) throw new Error('reserve refused');
    expect(createOpenTicket(other.pending, registry).adopt('a', bitmap, 20, 20).ok).toBe(true);
    const live = ledger.snapshot().liveBytes;
    Object.defineProperties(bitmap, { width: { value: 10 }, height: { value: 10 } });
    const ticket = open();
    const result = ticket.adopt('b', bitmap, 10, 10);
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ticket.state).toBe('pending');
    expect(ledger.snapshot().openReservations).toBe(1);
    ticket.fail();
    const snap = ledger.snapshot();
    expect(snap.openReservations).toBe(0);
    expect(snap.liveBytes).toBe(live);
  });

  it('adopt into a disposed document returns ok, releases immediately and reads released', () => {
    const { ledger, registry, open } = setup();
    registry.disposeDocument('doc');
    const ticket = open();
    expect(ticket.adopt('doc', fakeBitmap(), 10, 10).ok).toBe(true);
    expect(ticket.state).toBe('released');
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('adopt with a pre-dispose generation into a reopened document releases immediately', () => {
    const { ledger, registry, open } = setup();
    const before = registry.getDocumentGeneration('doc');
    registry.disposeDocument('doc');
    registry.registerBaseline('doc', fakeBitmap(), { ownership: 'adopt' });
    const ticket = open();
    expect(ticket.adopt('doc', fakeBitmap(), 10, 10, before).ok).toBe(true);
    expect(ledger.snapshot().liveBytes).toBe(0);
    expect(ticket.state).toBe('released');
  });
});

/** PEWORK-1415: the decoder's scratch outlives adoption, so it is charged until its producer says it is gone. */
describe('open ticket with producer-owned scratch', () => {
  const FINAL = 20;
  const SCRATCH = 30;
  const bitmapB = () => ({ width: 5, height: 1, close: () => undefined }) as unknown as ImageBitmap;

  /** Budget 100: photo A retains 40, photo B reserves 20 final + 30 scratch. */
  function openB() {
    const ledger = new WorkspaceMemoryLedger(100);
    const registry = new AssetRegistry();
    const a = acquireHolder(ledger, 'A', 40);
    const reserved = reserveForHolderWithScratch(ledger, FINAL, SCRATCH);
    if (!a.ok || !reserved.ok) throw new Error('expected A and B to fit');
    const committed = () => {
      ledger.assertConsistent();
      const s = ledger.snapshot();
      return s.budgetBytes - s.availableBytes;
    };
    expect(committed()).toBe(90);
    return {
      ledger,
      registry,
      committed,
      scratch: reserved.scratch,
      ticket: createOpenTicket(reserved.pending, registry),
    };
  }

  it('control: headroom inside the one reservation is returned at adoption and admits C early', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    acquireHolder(ledger, 'A', 40);
    const reserved = reserveForHolder(ledger, FINAL, SCRATCH);
    if (!reserved.ok) throw new Error('expected B to fit');
    expect(createOpenTicket(reserved.pending, new AssetRegistry()).adopt('b', bitmapB(), 5, 1).ok).toBe(true);
    expect(reserveForHolder(ledger, 15).ok).toBe(true);
  });

  it('keeps the scratch charged after adoption and refuses C until the producer drains it', () => {
    const { ledger, registry, committed, scratch, ticket } = openB();
    expect(ticket.adopt('b', bitmapB(), 5, 1)).toEqual({ ok: true });
    ticket.decodeSettled();
    expect(committed()).toBe(90);
    expect(reserveForHolder(ledger, 15)).toMatchObject({ ok: false, code: 'over-budget', needed: 15, available: 10 });
    expect(reserveForHolder(ledger, 11).ok).toBe(false);
    const exact = reserveForHolder(ledger, 10);
    if (!exact.ok) throw new Error('expected the exact fit to be admitted');
    exact.pending.fail();

    scratch.drained();
    scratch.drained();
    expect(scratch.held).toBe(false);
    expect(committed()).toBe(60);
    expect(reserveForHolder(ledger, 15).ok).toBe(true);
    expect(committed()).toBe(75);
    registry.disposeDocument('b');
    expect(committed()).toBe(55);
  });

  it('accepts the reverse order: the scratch drains first, then the bitmap is adopted', () => {
    const { committed, scratch, ticket } = openB();
    scratch.drained();
    expect(committed()).toBe(60);
    expect(ticket.adopt('b', bitmapB(), 5, 1).ok).toBe(true);
    expect(committed()).toBe(60);
  });

  it('cancel, a mismatch, a failed decode and a closed document never credit the scratch', () => {
    const cancelled = openB();
    cancelled.ticket.cancel();
    expect(cancelled.committed()).toBe(90);
    expect(cancelled.ticket.adopt('b', bitmapB(), 5, 1)).toMatchObject({ ok: false, code: 'cancelled' });
    cancelled.ticket.decodeSettled();
    expect(cancelled.committed()).toBe(70);
    cancelled.scratch.drained();
    expect(cancelled.committed()).toBe(40);

    const mismatched = openB();
    expect(mismatched.ticket.adopt('b', bitmapB(), 4, 1)).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(mismatched.committed()).toBe(90);
    mismatched.ticket.fail();
    expect(mismatched.committed()).toBe(70);

    const failed = openB();
    failed.ticket.fail();
    expect(failed.committed()).toBe(70);

    const closed = openB();
    expect(closed.ticket.adopt('b', bitmapB(), 5, 1).ok).toBe(true);
    closed.ticket.cancel();
    closed.registry.disposeDocument('b');
    expect(closed.committed()).toBe(70);
    // The document is reopened with a bitmap of its own while the first decoder still holds its scratch.
    closed.registry.registerBaseline('b', bitmapB(), { ownership: 'adopt' });
    const again = reserveForHolderWithScratch(closed.ledger, FINAL, 10);
    if (!again.ok) throw new Error('expected the reopen to fit');
    expect(createOpenTicket(again.pending, closed.registry).adopt('b', bitmapB(), 5, 1).ok).toBe(true);
    closed.scratch.drained();
    expect(closed.committed()).toBe(70);
    expect(again.scratch.held).toBe(true);
  });

  it('counts a bitmap shared by two opens once while each keeps its own scratch', () => {
    const { ledger, registry, committed, scratch, ticket } = openB();
    scratch.drained();
    const second = reserveForHolderWithScratch(ledger, FINAL, 10);
    if (!second.ok) throw new Error('expected the second open to fit');
    const shared = bitmapB();
    expect(ticket.adopt('b', shared, 5, 1).ok).toBe(true);
    expect(createOpenTicket(second.pending, registry).adopt('c', shared, 5, 1).ok).toBe(true);
    expect(committed()).toBe(70);
    registry.disposeDocument('b');
    expect(committed()).toBe(70);
    second.scratch.drained();
    expect(committed()).toBe(60);
    registry.disposeDocument('c');
    expect(committed()).toBe(40);
  });

  it('a refused scratch rolls back only its own final reservation and reports the whole need', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    acquireHolder(ledger, 'A', 40);
    const before = ledger.snapshot();
    expect(reserveForHolderWithScratch(ledger, FINAL, 41)).toEqual({
      ok: false,
      code: 'over-budget',
      message: 'needs 61 bytes, 60 available',
      needed: 61,
      available: 60,
    });
    expect(reserveForHolderWithScratch(ledger, FINAL, -1)).toMatchObject({ ok: false, code: 'invalid-size' });
    expect(ledger.snapshot()).toEqual(before);
    ledger.assertConsistent();
    expect(reserveForHolderWithScratch(ledger, FINAL, 40).ok).toBe(true);
  });

  it('a throwing settlement is reported, keeps the charge and can be finished without a double release', () => {
    const { committed, scratch } = openB();
    const fail = vi.spyOn(Reservation.prototype, 'fail').mockImplementationOnce(() => {
      throw new Error('settlement broke');
    });
    try {
      expect(() => scratch.drained()).toThrow('settlement broke');
      expect(scratch.held).toBe(true);
      expect(committed()).toBe(90);
      scratch.drained();
      scratch.drained();
      expect(fail).toHaveBeenCalledTimes(2);
      expect(committed()).toBe(60);
    } finally {
      fail.mockRestore();
    }
  });
});
