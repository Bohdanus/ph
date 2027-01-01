import { afterEach, describe, expect, it, vi } from 'vitest';
import { admitAppendCopy, claimAppendBacking } from '../append-admission.ts';
import { openPhysicalScope, pageView, createOpenPhysicalScope, type HeavyRelease } from '../open-physical-scope.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';

function setup(qualified: boolean) {
  const ledger = new WorkspaceMemoryLedger(1000);
  setExportMemoryPolicy(qualified ? { ledger, canvasCopies: 1, encoderCopies: 0, qualified: true } : null);
  return { ledger, scope: openPhysicalScope() };
}
const raster = () =>
  ({ width: 4, height: 3, close: vi.fn() }) as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };
afterEach(() => {
  expect(pageView().retryUnsettledMemory()).toBe(false);
  setExportMemoryPolicy(null);
});
describe.each([true, false])('append lower capability, qualified=%s', (qualified) => {
  it('refuses forged/cross-scope/expired before reservation', () => {
    const f = setup(qualified);
    const owner = f.scope.holdHeavy('append')!;
    owner();
    const wrong = createOpenPhysicalScope().holdHeavy('elsewhere')!;
    const open = Symbol('Open');
    expect(f.scope.hold(open)).toBe(true);
    try {
      for (const perm of [undefined, () => {}, wrong, owner]) {
        expect(admitAppendCopy({ width: 4, height: 3 }, perm as HeavyRelease).ok).toBe(false);
      }
      expect(f.ledger.snapshot().openReservations).toBe(0);
    } finally {
      f.scope.release(open);
      wrong();
    }
  });
  it('proves only a confirmed exact backing under its issuing operation and charge', () => {
    const f = setup(qualified);
    const owner = f.scope.holdHeavy('real decoder')!;
    const wrong = createOpenPhysicalScope().holdHeavy('elsewhere')!;
    const a = admitAppendCopy({ width: 4, height: 3 }, owner);
    if (!a.ok) throw Error('control not admitted');
    const exact = raster();
    const other = raster();
    let release: (() => void) | undefined;
    try {
      expect(claimAppendBacking(a.charge, owner, exact)).toBeNull();
      a.charge.start();
      release = a.charge.keep(exact);
      expect(claimAppendBacking(a.charge, wrong, exact)).toBeNull();
      expect(claimAppendBacking(a.charge, owner, other)).toBeNull();
      expect(claimAppendBacking({ ...a.charge }, owner, exact)).toBeNull();
      expect(claimAppendBacking(undefined, owner, exact)).toBeNull();
      const proof = claimAppendBacking(a.charge, owner, exact);
      expect(proof?.()).toBe(true);
      expect(claimAppendBacking(a.charge, owner, exact)).toBeNull();
      a.charge.transfer();
      expect(proof?.()).toBe(false);
      expect(claimAppendBacking(a.charge, owner, exact)).toBeNull();
      expect(exact.close).not.toHaveBeenCalled();
      expect(other.close).not.toHaveBeenCalled();
    } finally {
      release?.();
      a.charge.abandon();
      owner();
      wrong();
    }
    expect(exact.close).toHaveBeenCalledOnce();
    expect(other.close).not.toHaveBeenCalled();
  });

  it('issues a frozen charge, and a proof dies at the release of its backing without any transfer', () => {
    const f = setup(qualified);
    const owner = f.scope.holdHeavy('real decoder')!;
    const a = admitAppendCopy({ width: 4, height: 3 }, owner);
    if (!a.ok) throw Error('control not admitted');
    const exact = raster();
    // Identity is the key of the proof: a holder that could replace a method of the genuine charge could change what it proves.
    expect(Object.isFrozen(a.charge)).toBe(true);
    let release: (() => void) | undefined;
    try {
      a.charge.start();
      release = a.charge.keep(exact);
      const proof = claimAppendBacking(a.charge, owner, exact);
      expect(proof?.()).toBe(true);
      release?.();
      release = undefined;
      // Nothing transferred the charge: only the release of the backing it confirmed can have ended the proof.
      expect(proof?.()).toBe(false);
      expect(claimAppendBacking(a.charge, owner, exact)).toBeNull();
    } finally {
      release?.();
      a.charge.abandon();
      owner();
    }
    expect(exact.close).toHaveBeenCalledOnce();
  });

  it('proves nothing for a charge that was abandoned before it kept a backing', () => {
    const f = setup(qualified);
    const owner = f.scope.holdHeavy('real decoder')!;
    const a = admitAppendCopy({ width: 4, height: 3 }, owner);
    if (!a.ok) throw Error('control not admitted');
    const exact = raster();
    try {
      a.charge.start();
      a.charge.abandon();
      expect(a.charge.keep(exact)).toBeUndefined();
      expect(claimAppendBacking(a.charge, owner, exact)).toBeNull();
    } finally {
      a.charge.abandon();
      owner();
    }
    expect(exact.close).not.toHaveBeenCalled();
  });

  it('pins issued native work during cancellation and closes its exact late result', () => {
    const f = setup(qualified);
    const owner = f.scope.holdHeavy('Paste')!;
    const a = admitAppendCopy(qualified ? { width: 4, height: 3 } : undefined, owner);
    if (!a.ok) throw Error('control not admitted');
    const bitmap = raster();
    const open = Symbol('Open');
    try {
      a.charge.start();
      owner();
      expect(f.scope.hold(open)).toBe(false);
      expect(() => a.charge.keep(bitmap)).toThrow('authority ended');
      expect(bitmap.close).not.toHaveBeenCalled();
      a.charge.abandon();
      expect(bitmap.close).toHaveBeenCalledOnce();
      expect(f.ledger.snapshot().openReservations).toBe(0);
      expect(f.scope.hold(open)).toBe(true);
    } finally {
      a.charge.abandon();
      owner();
      f.scope.release(open);
    }
  });
  it('transfer retains exact live output independently of producer and permits another Open', () => {
    const f = setup(qualified);
    const owner = f.scope.holdHeavy('append')!;
    const a = admitAppendCopy({ width: 4, height: 3 }, owner);
    if (!a.ok) throw Error('control not admitted');
    const bitmap = raster();
    let release: (() => void) | undefined;
    const open = Symbol('Open');
    try {
      a.charge.start();
      release = a.charge.keep(bitmap);
      expect(release).toBeDefined();
      a.charge.transfer();
      owner();
      expect(f.scope.hold(open)).toBe(true);
      expect(bitmap.close).not.toHaveBeenCalled();
      expect(f.ledger.snapshot().liveBytes).toBe(qualified ? 48 : 0);
      release?.();
      expect(bitmap.close).toHaveBeenCalledOnce();
      expect(f.ledger.snapshot().liveBytes).toBe(0);
    } finally {
      a.charge.abandon();
      release?.();
      owner();
      f.scope.release(open);
    }
  });
  it('does not close a known foreign native result, including unmeasured Paste', () => {
    const f = setup(qualified);
    const owner = f.scope.holdHeavy('Paste')!;
    const a = admitAppendCopy(qualified ? { width: 4, height: 3 } : undefined, owner);
    if (!a.ok) throw Error('control not admitted');
    const bitmap = raster();
    pageView().noteBacking(bitmap);
    try {
      a.charge.start();
      expect(() => a.charge.keep(bitmap)).toThrow('aliases');
      a.charge.abandon();
      expect(bitmap.close).not.toHaveBeenCalled();
      expect(f.ledger.snapshot().openReservations).toBe(0);
    } finally {
      a.charge.abandon();
      owner();
    }
  });
});
