// OPEN DEFECT (independent review of PEWORK-628 S3, createOpenTicket.adopt): an `it.fails` tripwire. It states the behaviour the
// route will need and fails at 8e48be410; flip it to `it` when the ticket reconciles against the bitmap's own size.
//
// The ticket reconciles the reservation against `width * height * 4` taken from the CALLER's arguments, never from the
// ImageBitmap it is asked to charge. A route that passes the header's size (or any stale size) beside a bitmap that
// decoded larger is accepted, and the ledger then counts the reserved bytes for a bigger raster: an undercount of
// retained memory, which is exactly what the "header lying about its size" case must not allow.
// Expected after a fix: refused with `size-mismatch`, reservation returned, nothing charged.
import { describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { createOpenTicket } from '../open-ticket.ts';

describe('OPEN DEFECT: the ticket must reconcile against the real bitmap size', () => {
  it.fails('refuses a 20x20 bitmap adopted with the header size 10x10', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    const registry = new AssetRegistry();
    const reserved = reserveForHolder(ledger, 10 * 10 * 4, 0);
    if (!reserved.ok) throw new Error('reserve refused');
    const ticket = createOpenTicket(reserved.pending, registry);
    const decoded = { width: 20, height: 20, close: () => undefined } as unknown as ImageBitmap;

    const result = ticket.adopt('doc', decoded, 10, 10);

    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0, availableBytes: 10_000 });
  });
});
