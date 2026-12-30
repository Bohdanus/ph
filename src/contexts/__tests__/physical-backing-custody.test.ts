import { describe, expect, it, vi } from 'vitest';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { FreshBacking } from '../physical-backing-custody.ts';
import { createOpenPhysicalScope, pageView } from '../open-physical-scope.ts';

const bitmap = (width = 2, height = 3) =>
  ({ width, height, close: vi.fn() }) as unknown as ImageBitmap & {
    close: ReturnType<typeof vi.fn>;
  };

describe('exclusive physical custody', () => {
  it.each([true, false])('does not replace a bound identity (numeric policy: %s)', (gated) => {
    const ledger = gated ? new WorkspaceMemoryLedger(128) : null;
    const grant = new FreshBacking(ledger, 2, 3);
    const first = bitmap();
    const foreign = bitmap();
    grant.bind(first);
    grant.confirm();
    expect(() => grant.bind(foreign)).toThrow();
    grant.release();
    grant.release();
    expect(first.close).toHaveBeenCalledOnce();
    expect(foreign.close).not.toHaveBeenCalled();
    expect(() => grant.bind(foreign)).toThrow();
    expect(ledger?.snapshot().liveBytes ?? 0).toBe(0);
  });

  it.each([true, false])('rejects shared identities without destructive cleanup (numeric policy: %s)', (gated) => {
    const ledger = gated ? new WorkspaceMemoryLedger(128) : null;
    const first = new FreshBacking(ledger, 2, 3);
    const second = new FreshBacking(ledger, 2, 3);
    const raster = bitmap();
    first.bind(raster);
    first.confirm();
    expect(() => second.bind(raster)).toThrow();
    second.release();
    expect(raster.close).not.toHaveBeenCalled();
    first.release();
    expect(raster.close).toHaveBeenCalledOnce();
  });

  it.each([16, 24])('does not retire a foreign numerical holder (%s bytes)', (bytes) => {
    const ledger = new WorkspaceMemoryLedger(128);
    const foreign = bitmap();
    const owner = ledger.adopt(foreign, bytes);
    const grant = new FreshBacking(ledger, 2, 3);
    expect(() => grant.bind(foreign)).toThrow();
    grant.release();
    expect(foreign.close).not.toHaveBeenCalled();
    expect(ledger.snapshot().liveBytes).toBe(bytes);
    owner.release();
  });

  it('does not retire an already published identity without a policy', () => {
    const foreign = bitmap();
    pageView().noteBacking(foreign);
    const grant = new FreshBacking(null, 2, 3);
    expect(() => grant.bind(foreign)).toThrow();
    grant.release();
    expect(foreign.close).not.toHaveBeenCalled();
  });

  it('retains the grant for a genuinely fresh malformed result until physical cleanup succeeds', () => {
    const ledger = new WorkspaceMemoryLedger(128);
    const raster = bitmap(3, 2);
    const grant = new FreshBacking(ledger, 2, 3);
    grant.bind(raster);
    expect(() => grant.confirm()).toThrow();
    raster.close.mockImplementation(() => {
      throw new Error('native close refused');
    });
    expect(() => grant.release()).toThrow();
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: 24, openReservations: 1 });
    expect(pageView().holdHeavy('independent allocation')).toBeNull();
    raster.close.mockImplementation(() => undefined);
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: 0, openReservations: 0 });
  });

  it('registers before cleanup and refuses nested allocation even when cleanup returns success', () => {
    const scope = createOpenPhysicalScope();
    const receipt = {};
    expect(
      scope.retire(receipt, () => {
        expect(scope.holdHeavy('nested allocation')).toBeNull();
        expect(scope.memoryUnconfirmed()).toBe(true);
        return true;
      })
    ).toBe(true);
    const release = scope.holdHeavy('after settlement');
    expect(release).not.toBeNull();
    expect(scope.beginTopology({})).toBe(false);
    expect(scope.holdHeavy('overlap')).toBeNull();
    release?.();
  });

  it('new debt arising during cleanup cannot be hidden by an earlier successful settlement', () => {
    const scope = createOpenPhysicalScope();
    const first = {};
    const second = {};
    let ready = false;
    expect(
      scope.retire(first, () => {
        if (!ready) return false;
        scope.retire(second, () => false);
        return true;
      })
    ).toBe(false);
    ready = true;
    expect(scope.holdHeavy('new allocation')).toBeNull();
    expect(scope.observe().questions).toBe(1);
  });
});
