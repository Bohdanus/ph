import { describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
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

  it('refuses a decoded size that differs from the reservation and returns it', () => {
    const { ledger, open } = setup();
    const ticket = open();
    const result = ticket.adopt('doc', fakeBitmap(), 20, 20);
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ticket.state).toBe('failed');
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

  it('a ledger-side size mismatch against a live identity of another size returns the reservation', () => {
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
    expect(ticket.state).toBe('failed');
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
