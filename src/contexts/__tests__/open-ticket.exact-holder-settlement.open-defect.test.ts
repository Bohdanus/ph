/**
 * PEWORK-1964: OPEN DEFECT. An open ticket whose charge release throws still reads as settled: `released` while the release
 * is running, and `adopted` with an `ok` result once it has failed, which is what Add takes for ready to publish. The
 * `it.fails` cases are expected to fail while that is so; drop `.fails` as the repair lands. From the draft PR 272, split
 * so that each defect is pinned alone.
 *
 * The ledger, registry and ticket are the real ones. The fault is injected into the one capability the ticket is given.
 * Nothing here says a browser or the shipped ledger can throw from a release.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  type HolderCapability,
  WorkspaceMemoryLedger,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { createOpenTicket } from '../open-ticket.ts';

const BYTES = 48;

/** B holds the bitmap and stays. A is a ticket for the same bitmap, opened for a document that is disposed meanwhile. */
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

/** Adopts A on its stale generation, which releases its charge at once, and that release fails as told. */
function adoptWithAFailingRelease(fault: 'before' | 'after') {
  const parts = fixture();
  const { held, ticket, bitmap, oldGeneration } = parts;
  // The capability the ticket releases is the one its reservation hands out when the bitmap is adopted.
  const materialize = held.reservation.materialize.bind(held.reservation);
  const statesDuringRelease: string[] = [];
  let exact: HolderCapability | undefined;
  const failure = new Error('injected holder release fault');
  const release = vi.fn();
  vi.spyOn(held.reservation, 'materialize').mockImplementation((identity) => {
    const issued = materialize(identity);
    exact = issued;
    release.mockImplementation(() => {
      statesDuringRelease.push(ticket.state);
      if (fault === 'after') issued.release();
      throw failure;
    });
    return Object.freeze({ ...issued, release });
  });
  const result = ticket.adopt('a', bitmap, 4, 3, oldGeneration);
  /** Gives back whatever the fault left, by the exact token. The injected callback is never retried. */
  const cleanUp = () => {
    exact?.release();
    parts.registry.disposeDocument('b');
    expect(parts.ledger.snapshot().liveBytes).toBe(0);
    parts.ledger.assertConsistent();
  };
  return { ...parts, result, release, failure, statesDuringRelease, cleanUp };
}

describe('a stale attachment beside an independent holder of the same bitmap', () => {
  it('settles only A when giving back its charge works', () => {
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
});

describe.each(['before', 'after'] as const)('a release that throws %s taking effect', (fault) => {
  it('is recorded and tried once, leaves B charged and the bitmap open', () => {
    const { ledger, registry, bitmap, sibling, release, failure, cleanUp } = adoptWithAFailingRelease(fault);
    try {
      expect(registry.releaseFailures).toEqual([{ documentId: 'a', error: failure }]);
      registry.disposeDocument('a');
      expect(release).toHaveBeenCalledOnce();
      expect(sibling.state).toBe('adopted');
      expect(ledger.snapshot()).toMatchObject({ liveBytes: BYTES, liveAllocations: 1, openReservations: 0 });
      // Only B leaving shows which it was: the total alone never did.
      registry.disposeDocument('b');
      expect(ledger.snapshot().liveBytes).toBe(fault === 'before' ? BYTES : 0);
      expect(bitmap.close).not.toHaveBeenCalled();
    } finally {
      cleanUp();
    }
  });

  it.fails('does not read as released while the release is still running', () => {
    const { statesDuringRelease, cleanUp } = adoptWithAFailingRelease(fault);
    try {
      expect(statesDuringRelease).not.toContain('released');
    } finally {
      cleanUp();
    }
  });

  it.fails('does not tell the caller the photo is adopted and ready', () => {
    const { result, ticket, cleanUp } = adoptWithAFailingRelease(fault);
    try {
      expect(result.ok && ticket.state === 'adopted').toBe(false);
    } finally {
      cleanUp();
    }
  });
});
