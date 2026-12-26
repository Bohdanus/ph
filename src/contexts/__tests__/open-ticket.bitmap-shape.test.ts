// Reviewer proposal for PEWORK-628 (commit 4a5ae4d21). Goes at src/contexts/__tests__/open-ticket.bitmap-shape.test.ts. Passes at HEAD.
// Kills mutants M03 (drop the identity.width safe-integer guard), M07 (drop the caller-height vs bitmap-height comparison) and
// M68 (drop the identity.height safe-integer guard). The existing tests only vary the WIDTH ([5,20], [0,10], [NaN,10]) or make the
// byte count differ, so a height-only disagreement whose byte count still equals the reservation was never exercised.
import { describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { createOpenTicket } from '../open-ticket.ts';

const bitmap = (width: number, height: number): ImageBitmap =>
  ({ width, height, close: () => undefined }) as unknown as ImageBitmap;

function open(finalBytes: number) {
  const ledger = new WorkspaceMemoryLedger(10_000);
  const reserved = reserveForHolder(ledger, finalBytes, 0);
  if (!reserved.ok) throw new Error('reserve refused');
  return { ledger, ticket: createOpenTicket(reserved.pending, new AssetRegistry()) };
}

describe('open ticket: the decoded bitmap has the shape the caller says, not only the byte count', () => {
  it('refuses a bitmap whose HEIGHT differs from the caller height when the byte count still equals the reservation', () => {
    const { ledger, ticket } = open(400); // 20 x 5 x 4
    const result = ticket.adopt('doc', bitmap(20, 5), 20, 10);
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ticket.state).toBe('pending');
    expect(ledger.snapshot()).toMatchObject({ openReservations: 1 });
    ticket.fail();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0, availableBytes: 10_000 });
  });

  it('refuses a bitmap whose WIDTH differs from the caller width when the byte count still equals the reservation', () => {
    const { ledger, ticket } = open(400); // 5 x 20 x 4
    const result = ticket.adopt('doc', bitmap(5, 20), 10, 20);
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ledger.snapshot()).toMatchObject({ openReservations: 1 });
    ticket.fail();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0, availableBytes: 10_000 });
  });

  it.each([
    [2.5, 4],
    [4, 2.5],
  ])('refuses fractional dimensions %s x %s even though width * height * 4 equals the reservation', (width, height) => {
    const { ledger, ticket } = open(40);
    const result = ticket.adopt('doc', bitmap(width, height), width, height);
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(ledger.snapshot()).toMatchObject({ openReservations: 1 });
    ticket.fail();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0, availableBytes: 10_000 });
  });

  it('accepts exactly the reserved shape and charges it once', () => {
    const { ledger, ticket } = open(400);
    expect(ticket.adopt('doc', bitmap(20, 5), 20, 5)).toEqual({ ok: true });
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 400, openReservations: 0 });
  });
});
