import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { getExportMemoryPolicy, setExportMemoryPolicy, type ExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  beginHeavyResource,
  openPhysicalScope,
  pageView,
  resetOpenPhysicalScopeForTests,
} from '../open-physical-scope.ts';

const policy = (): ExportMemoryPolicy => ({
  ledger: new WorkspaceMemoryLedger(1024),
  qualified: true,
  canvasCopies: 1,
  encoderCopies: 0,
});

afterEach(() => {
  resetOpenPhysicalScopeForTests();
  setExportMemoryPolicy(null);
});

describe('memory policy changes at the physical-work boundary', () => {
  it.each(['no policy', 'empty old ledger'] as const)(
    'keeps %s while an exact physical retirement waits',
    (profile) => {
      if (profile === 'empty old ledger') setExportMemoryPolicy(policy());
      const before = getExportMemoryPolicy();
      const next = policy();
      const page = pageView();
      const receipt = {};
      let canSettle = false;
      const retire = vi.fn(() => canSettle);
      expect(page.retire(receipt, retire)).toBe(false);
      expect(page.hasUnsettledMemory()).toBe(true);
      if (before) expect(before.ledger.snapshot()).toMatchObject({ liveAllocations: 0, openReservations: 0 });

      try {
        expect.soft(() => setExportMemoryPolicy(next)).toThrow();
        expect.soft(getExportMemoryPolicy()).toBe(before);
        expect(retire).toHaveBeenCalledTimes(1);
        expect(page.hasUnsettledMemory()).toBe(true);
        expect(next.ledger.snapshot()).toMatchObject({ liveAllocations: 0, openReservations: 0 });
      } finally {
        canSettle = true;
        expect(page.retire(receipt, retire)).toBe(true);
      }

      expect(page.hasUnsettledMemory()).toBe(false);
      setExportMemoryPolicy(next);
      expect(getExportMemoryPolicy()?.ledger).toBe(next.ledger);
    }
  );

  it('refuses policy installation while the released parent still has a started child', () => {
    const page = pageView();
    const owner = page.holdHeavy('policy-lifetime fixture');
    if (!owner) throw new Error('test owner was not admitted');
    const child = beginHeavyResource(owner);
    if (!child) throw new Error('test child was not admitted');
    child.start();
    owner();
    expect(page.heavyHeld()).toBe(true);
    expect(page.hasUnsettledMemory()).toBe(false);
    const next = policy();

    try {
      expect.soft(() => setExportMemoryPolicy(next)).toThrow();
      expect.soft(getExportMemoryPolicy()).toBeNull();
      expect(page.heavyHeld()).toBe(true);
    } finally {
      child.finish();
    }

    expect(page.heavyHeld()).toBe(false);
    setExportMemoryPolicy(next);
    expect(getExportMemoryPolicy()?.ledger).toBe(next.ledger);
  });

  it('checks again if reading proposed policy data starts physical work', () => {
    const page = pageView();
    const next = policy();
    const held: { release?: () => void } = {};
    const incoming = {
      ...next,
      get canvasCopies() {
        held.release ??= page.holdHeavy('policy data getter') ?? undefined;
        if (!held.release) throw new Error('fixture getter was not able to acquire the page');
        return next.canvasCopies;
      },
    };

    try {
      expect.soft(() => setExportMemoryPolicy(incoming)).toThrow();
      expect.soft(getExportMemoryPolicy()).toBeNull();
      expect(page.heavyHeld()).toBe(true);
    } finally {
      held.release?.();
    }

    expect(page.heavyHeld()).toBe(false);
    setExportMemoryPolicy(next);
    expect(getExportMemoryPolicy()?.ledger).toBe(next.ledger);
  });

  it('refuses reentrant policy installation while admission is still deciding', () => {
    const scope = openPhysicalScope();
    const next = policy();
    let refused = false;
    // The test-only legacy question port runs before a pending owner is visible to PageView.
    const unregister = scope.registerQuestion('policy admission probe', () => {
      try {
        setExportMemoryPolicy(next);
      } catch {
        refused = true;
      }
      return false;
    });
    try {
      const release = scope.holdHeavy('test admission');
      if (!release) throw new Error('the outer fixture owner was not admitted');
      release();
      expect.soft(refused).toBe(true);
      expect.soft(getExportMemoryPolicy()).toBeNull();
    } finally {
      unregister();
    }
  });

  it('preserves the numeric-ledger refusal and accepts a drained fixture', () => {
    const old = policy();
    setExportMemoryPolicy(old);
    const before = getExportMemoryPolicy();
    const reservation = old.ledger.reserve(16, 0);
    const next = policy();
    try {
      expect(() => setExportMemoryPolicy(next)).toThrow(/still in use/);
      expect(getExportMemoryPolicy()).toBe(before);
    } finally {
      reservation.fail();
    }
    setExportMemoryPolicy(next);
    expect(getExportMemoryPolicy()?.ledger).toBe(next.ledger);
  });
});
