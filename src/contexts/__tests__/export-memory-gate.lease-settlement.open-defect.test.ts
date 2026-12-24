/**
 * TRIPWIRES for an open defect (tracked as PEWORK-1241), beside export-memory-gate.test.ts. Each `it.fails` passes while the
 * defect is present and starts failing the day it is fixed; then delete `.fails` and keep the test as the regression guard.
 *
 * PEWORK-1155 made a failed `release()` retryable, but the only production code that releases a lease, the `finally` of
 * `withExportMemory` and the `finally` of `useFile.handleImageSave`, calls `release()` exactly once and drops the handle. When that
 * single call throws part-way:
 *   1. the reservations that did not settle stay in the ledger for good (nobody holds the lease any more), and
 *   2. the settlement error replaces the outcome of the work (the encode's own error, or its success).
 * With no qualified policy active the gate is dormant, so nothing is observed today. These tests do not exercise a real ledger
 * failure (the real ledger cannot throw while settling a reservation it granted); they inject one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { withExportMemory, type ExportMemoryPolicy } from '../export-memory-gate.ts';

const BUDGET = 20_000_000;
const policy = (): ExportMemoryPolicy => ({
  ledger: new WorkspaceMemoryLedger(BUDGET),
  canvasCopies: 2,
  encoderCopies: 1,
  qualified: true,
});

/** The first reservation's fail() throws once, before settling. */
function failFirstSettlementOnce(p: ExportMemoryPolicy): void {
  const reserve = p.ledger.tryReserve.bind(p.ledger);
  vi.spyOn(p.ledger, 'tryReserve').mockImplementation((finalBytes, peakExtraBytes) => {
    const result = reserve(finalBytes, peakExtraBytes);
    if (result.ok) {
      vi.spyOn(result.reservation, 'fail').mockImplementationOnce(() => {
        throw new Error('injected settlement failure');
      });
    }
    return result;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OPEN DEFECT (PEWORK-1241): a settlement failure in the finally of withExportMemory', () => {
  it.fails('does not strand the export bytes in the ledger when the one release call throws', async () => {
    const p = policy();
    failFirstSettlementOnce(p);
    await withExportMemory(p, { width: 1000, height: 500 }, () => 'encoded').catch(() => undefined);
    // Fails today: 6,000,000 bytes stay reserved and the lease handle is gone, so nothing can ever return them.
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: BUDGET, openReservations: 0 });
  });

  it.fails('reports the encode failure, not the cleanup failure, when both happen', async () => {
    const p = policy();
    failFirstSettlementOnce(p);
    // Fails today: the rejection is 'injected settlement failure'; the encode error is lost.
    await expect(
      withExportMemory(p, { width: 1000, height: 500 }, () => {
        throw new Error('encode failed');
      })
    ).rejects.toThrow('encode failed');
  });
});
