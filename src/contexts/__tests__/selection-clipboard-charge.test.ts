// PEWORK-1538: the clipboard's hold on its raster, the class on its own, against the real ledger and its leases.
//
// The hook tests reach this class only through whole copies and pastes, where some of its guards cannot be reached (a
// second hold on one canvas, a store that closes and opens again, two dropped rasters at once, a ledger that throws on
// release). They are the guards that keep a lease from being dropped or counted twice, so they are pinned here directly.
// Lives under src/, so no meta-test registration is needed.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SelectionClipboardCharge } from '../selection-clipboard-charge.ts';
import {
  LedgerError,
  WorkspaceMemoryLedger,
  type HolderCapability,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { acquireHolder, type HolderLease, type HolderLedger } from '../../engine/memory/workspace-holder-lease.ts';

const BYTES = 64;
const raster = () => ({}) as object;
/** How many rasters the charge still refers to: a hold that is given back must not keep its canvas reachable. */
const referred = (charge: SelectionClipboardCharge) =>
  (charge as unknown as { holds: Map<object, unknown> }).holds.size;

function setup(budget = 1 << 20) {
  const ledger = new WorkspaceMemoryLedger(budget);
  const charge = new SelectionClipboardCharge();
  const lease = (identity: object, bytes = BYTES): HolderLease => {
    const acquired = acquireHolder(ledger, identity, bytes);
    if (!acquired.ok) throw new Error(acquired.message);
    return acquired.lease;
  };
  const live = () => {
    ledger.assertConsistent();
    const { liveBytes, liveAllocations } = ledger.snapshot();
    return { bytes: liveBytes, allocations: liveAllocations };
  };
  return { ledger, charge, lease, live };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hold and retain', () => {
  it('keeps a hold while its raster is the one named, and gives it back once when another is named', () => {
    const { charge, lease, live } = setup();
    const first = raster();
    charge.hold(first, lease(first));

    charge.retain(first);
    charge.retain(first);
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });
    expect(referred(charge)).toBe(1);

    charge.retain(raster());
    expect(live()).toEqual({ bytes: 0, allocations: 0 });
    expect(referred(charge)).toBe(0);
    charge.retain(null);
    expect(live()).toEqual({ bytes: 0, allocations: 0 });
  });

  it.each([null, undefined])('lets go of every hold when the clipboard names %s', (named) => {
    const { charge, lease, live } = setup();
    const [a, b, c] = [raster(), raster(), raster()];
    for (const item of [a, b, c]) charge.hold(item, lease(item));
    expect(live()).toEqual({ bytes: 3 * BYTES, allocations: 3 });

    charge.retain(named);

    expect(live()).toEqual({ bytes: 0, allocations: 0 });
  });

  it('lets go of every raster but the named one, however many were held', () => {
    const { charge, lease, live } = setup();
    const [a, b, c] = [raster(), raster(), raster()];
    for (const item of [a, b, c]) charge.hold(item, lease(item));

    charge.retain(b);

    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });
    charge.retain(null);
    expect(live()).toEqual({ bytes: 0, allocations: 0 });
  });

  it('answers a second hold on a raster already held by giving the new lease back, and keeps the first', () => {
    const { ledger, charge, lease, live } = setup();
    const only = raster();
    const first = lease(only);
    charge.hold(only, first);
    const second = lease(only);
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });

    charge.hold(only, second);

    expect(second.released).toBe(true);
    expect(first.released).toBe(false);
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });
    charge.retain(null);
    expect(first.released).toBe(true);
    expect(live()).toEqual({ bytes: 0, allocations: 0 });
    ledger.assertConsistent();
  });
});

describe('a store that goes and comes back', () => {
  it('refuses a hold once closed, taking the offered lease back at once, and accepts holds again once opened', () => {
    const { charge, lease, live } = setup();
    const kept = raster();
    charge.hold(kept, lease(kept));

    charge.close();
    expect(live()).toEqual({ bytes: 0, allocations: 0 });

    const late = raster();
    const offered = lease(late);
    charge.hold(late, offered);
    expect(offered.released).toBe(true);
    expect(live()).toEqual({ bytes: 0, allocations: 0 });

    charge.open();
    const again = raster();
    const accepted = lease(again);
    charge.hold(again, accepted);
    expect(accepted.released).toBe(false);
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });

    charge.close();
    charge.close();
    expect(live()).toEqual({ bytes: 0, allocations: 0 });
  });
});

describe('a second holder for a reader that may outlast a replacement', () => {
  it('costs no byte, survives the replacement, and is given back once however often it is called', () => {
    const { ledger, charge, lease, live } = setup();
    const source = raster();
    charge.hold(source, lease(source));

    const giveBack = charge.borrow(ledger, source)!;
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });
    charge.retain(null);
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });

    giveBack();
    giveBack();
    expect(live()).toEqual({ bytes: 0, allocations: 0 });
  });

  it('answers null, and takes nothing, when the ledger refuses the second hold on a raster that is held', () => {
    const { ledger, charge, lease, live } = setup();
    const source = raster();
    charge.hold(source, lease(source));
    const refusing = new Proxy(ledger, {
      get(target, key) {
        if (key === 'adopt') {
          return () => {
            throw new LedgerError('over-budget', 'the ledger refused');
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    expect(charge.borrow(refusing, source)).toBeNull();
    // The first hold is untouched and still the only one.
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });
  });

  it('takes nothing for a raster that is not held, not even an empty allocation', () => {
    const { ledger, charge, live } = setup();

    const giveBack = charge.borrow(ledger, raster())!;

    expect(live()).toEqual({ bytes: 0, allocations: 0 });
    expect(() => giveBack()).not.toThrow();
  });

  it('is a second reference of the same size, so a raster held by someone else is not counted twice', () => {
    const { ledger, charge, lease, live } = setup();
    const source = raster();
    const other = ledger.adopt(source, BYTES);
    charge.hold(source, lease(source));
    const giveBack = charge.borrow(ledger, source)!;
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });

    charge.retain(null);
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });
    giveBack();
    expect(live()).toEqual({ bytes: BYTES, allocations: 1 });
    other.release();
    expect(live()).toEqual({ bytes: 0, allocations: 0 });
  });
});

/** A ledger whose capabilities answer for their release as the test says, over a real one for the counting. */
function faulty(throwFor: (identity: object) => boolean) {
  const real = new WorkspaceMemoryLedger(1 << 20);
  const thrown: object[] = [];
  const ledger: HolderLedger = {
    adopt(identity, bytes) {
      const capability = real.adopt(identity, bytes);
      return {
        ...capability,
        release() {
          if (typeof identity === 'object' && throwFor(identity)) {
            thrown.push(identity);
            throw new LedgerError('settled', 'the ledger could not say');
          }
          return capability.release();
        },
      } as HolderCapability;
    },
  };
  return { real, ledger, thrown };
}

describe('a ledger that cannot say whether a release took effect', () => {
  it('does not strand the other holds, logs it once, and does not try the same hold again', () => {
    const { real, ledger, thrown } = faulty((identity) => identity === bad);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bad = raster();
    const good = raster();
    const charge = new SelectionClipboardCharge();
    for (const item of [bad, good]) {
      const acquired = acquireHolder(ledger, item, BYTES);
      if (!acquired.ok) throw new Error(acquired.message);
      charge.hold(item, acquired.lease);
    }

    expect(() => charge.retain(null)).not.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('Unable to release the clipboard memory charge', expect.any(LedgerError));
    // The one that could not be given back stays counted; the other did not wait for it.
    expect(real.snapshot().liveBytes).toBe(BYTES);
    expect(thrown).toEqual([bad]);

    charge.retain(null);
    charge.close();
    expect(thrown).toEqual([bad]);
    expect(real.snapshot().liveBytes).toBe(BYTES);
  });

  it('gives a borrowed hold back without throwing, and logs it', () => {
    const { real, ledger, thrown } = faulty((identity) => identity === source);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const source = raster();
    const charge = new SelectionClipboardCharge();
    const held = acquireHolder(real, source, BYTES);
    if (!held.ok) throw new Error(held.message);
    charge.hold(source, held.lease);

    const giveBack = charge.borrow(ledger, source)!;
    expect(() => giveBack()).not.toThrow();

    expect(thrown).toEqual([source]);
    expect(log).toHaveBeenCalledWith('Unable to release the clipboard memory charge', expect.any(LedgerError));
  });
});
