import { describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../architecture-workspace-memory-ledger.ts';
import { runAdmittedWorker } from '../admitted-worker-work.ts';

const footprint = { inputBytes: 4, maxOutputBytes: 8, scratchBytes: 12 };

describe('admitted worker work', () => {
  it('refuses before allocating staging', async () => {
    const ledger = new WorkspaceMemoryLedger(23);
    const input = vi.fn(() => new ArrayBuffer(4));
    const transport = { run: vi.fn(async () => ({ status: 'completed' as const, output: new ArrayBuffer(8) })) };
    expect(await runAdmittedWorker(ledger, transport, footprint, input)).toMatchObject({ ok: false, code: 'over-budget' });
    expect(input).not.toHaveBeenCalled();
    expect(transport.run).not.toHaveBeenCalled();
  });

  it('keeps the output charged until its owner releases the lease', async () => {
    const ledger = new WorkspaceMemoryLedger(24);
    const transport = { run: async () => ({ status: 'completed' as const, output: new ArrayBuffer(4) }) };
    const result = await runAdmittedWorker(ledger, transport, footprint, () => new ArrayBuffer(4));
    if (!result.ok || result.status !== 'completed') throw new Error('expected completion');
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 8, availableBytes: 16 });
    result.lease.release();
    expect(ledger.snapshot().availableBytes).toBe(24);
  });

  it('retains the entire charge when worker drain is uncertain', async () => {
    const ledger = new WorkspaceMemoryLedger(24);
    const transport = { run: async () => ({ status: 'drain-uncertain' as const, error: new Error('lost') }) };
    const result = await runAdmittedWorker(ledger, transport, footprint, () => new ArrayBuffer(4));
    if (!result.ok || result.status !== 'drain-uncertain') throw new Error('expected uncertainty');
    expect(ledger.snapshot()).toMatchObject({ availableBytes: 0, cancelledBytes: 24 });
    result.confirmExternalDrain();
    result.confirmExternalDrain();
    expect(ledger.snapshot().availableBytes).toBe(24);
  });
});
