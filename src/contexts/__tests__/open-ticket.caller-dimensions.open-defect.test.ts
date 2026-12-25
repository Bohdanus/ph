import { describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { createOpenTicket } from '../open-ticket.ts';

describe('the ticket reconciles against the real bitmap size', () => {
  it('refuses a 20x20 bitmap adopted with the header size 10x10', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    const registry = new AssetRegistry();
    const reserved = reserveForHolder(ledger, 10 * 10 * 4, 0);
    if (!reserved.ok) throw new Error('reserve refused');
    const ticket = createOpenTicket(reserved.pending, registry);
    const decoded = { width: 20, height: 20, close: () => undefined } as unknown as ImageBitmap;

    const result = ticket.adopt('doc', decoded, 10, 10);

    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ledger.snapshot()).toMatchObject({ openReservations: 1 });
    ticket.fail();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0, availableBytes: 10_000 });
  });
  it.each([
    [5, 20],
    [0, 10],
    [NaN, 10],
  ])('refuses invalid or differently shaped decoded bitmap %s x %s', (width, height) => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    const reserved = reserveForHolder(ledger, 400, 0);
    if (!reserved.ok) throw new Error('reserve refused');
    const ticket = createOpenTicket(reserved.pending, new AssetRegistry());
    const decoded = { width, height, close: () => undefined } as unknown as ImageBitmap;
    expect(ticket.adopt('doc', decoded, 10, 10)).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ledger.snapshot()).toMatchObject({ openReservations: 1 });
    ticket.fail();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
  });
});
