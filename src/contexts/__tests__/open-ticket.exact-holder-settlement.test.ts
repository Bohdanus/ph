import { describe, expect, it, vi } from 'vitest';

import {
  type HolderCapability,
  WorkspaceMemoryLedger,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { createOpenTicket } from '../open-ticket.ts';

const BYTES = 48;

function fixture() {
  const ledger = new WorkspaceMemoryLedger(4 * BYTES);
  const registry = new AssetRegistry();
  const bitmap = { width: 4, height: 3, close: vi.fn() } as unknown as ImageBitmap;
  const opened = reserveForHolder(ledger, BYTES, 0);
  if (!opened.ok) throw new Error('B reservation refused');
  const sibling = createOpenTicket(opened.pending, registry);
  expect(sibling.adopt('b', bitmap, 4, 3)).toEqual({ ok: true });
  const held = ledger.tryReserve(BYTES, 0);
  if (!held.ok) throw new Error('A reservation refused');
  const reserved = reserveForHolder({ adopt: ledger.adopt.bind(ledger), tryReserve: () => held }, BYTES, 0);
  if (!reserved.ok) throw new Error('A adapter refused');
  const ticket = createOpenTicket(reserved.pending, registry);
  const oldGeneration = registry.getDocumentGeneration('a');
  registry.disposeDocument('a');
  expect(registry.getDocumentGeneration('a')).not.toBe(oldGeneration);
  return { ledger, registry, bitmap, held, sibling, ticket, oldGeneration };
}

describe('stale OpenTicket attachment with an independent holder of the same bitmap', () => {
  it('settles only A when stale attachment succeeds in giving back its charge', () => {
    const { ledger, registry, bitmap, sibling, ticket, oldGeneration } = fixture();
    ticket.adopt('a', bitmap, 4, 3, oldGeneration);
    expect(ticket.state).toBe('released');
    expect(sibling.state).toBe('adopted');
    expect(ledger.snapshot().liveBytes).toBe(BYTES);
    registry.disposeDocument('b');
    expect(ledger.snapshot().liveBytes).toBe(0);
    expect(bitmap.close).not.toHaveBeenCalled();
    ledger.assertConsistent();
  });

  it.each(['before', 'after'] as const)(
    'does not expose terminal or publication-ready state on %s-effect failure',
    (fault) => {
      const { held, ledger, registry, bitmap, sibling, ticket, oldGeneration } = fixture();
      const materialize = held.reservation.materialize.bind(held.reservation);
      const statesDuringRelease: string[] = [];
      let exact: HolderCapability | undefined;
      let releases = 0;
      const failure = new Error('injected holder release fault');
      vi.spyOn(held.reservation, 'materialize').mockImplementation((identity) => {
        const issued = materialize(identity);
        exact = issued;
        return Object.freeze({
          ...issued,
          release() {
            releases++;
            statesDuringRelease.push(ticket.state);
            if (fault === 'after') issued.release();
            throw failure;
          },
        });
      });

      try {
        const result = ticket.adopt('a', bitmap, 4, 3, oldGeneration);
        expect(registry.releaseFailures).toEqual([{ documentId: 'a', error: failure }]);
        expect(ledger.snapshot()).toMatchObject({
          liveBytes: BYTES,
          liveAllocations: 1,
          openReservations: 0,
        });
        expect(sibling.state).toBe('adopted');

        expect.soft(statesDuringRelease).not.toContain('released');
        expect.soft(result.ok && ticket.state === 'adopted').toBe(false);

        registry.disposeDocument('a');
        expect(releases).toBe(1);
        expect(ledger.snapshot().liveBytes).toBe(BYTES);
        registry.disposeDocument('b');
        expect(ledger.snapshot().liveBytes).toBe(fault === 'before' ? BYTES : 0);
        expect(bitmap.close).not.toHaveBeenCalled();
      } finally {
        // The fixture owns the trusted exact token. Do not retry the injected callback or release by bitmap identity.
        exact?.release();
        registry.disposeDocument('b');
        expect(ledger.snapshot().liveBytes).toBe(0);
        ledger.assertConsistent();
      }
    }
  );
});
