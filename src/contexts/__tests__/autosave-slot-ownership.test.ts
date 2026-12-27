import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTOSAVE_SLOT_LOCK_NAME, type SlotOwnershipState } from '../autosave-slot-ownership.ts';
import { StrictWebLocks, installWebLocks } from './fake-web-locks.ts';

// PEWORK-1651: the claim of the one writer of the recovery slot, against a strict in-memory Web Locks manager.

// The global test setup replaces the claim by one that always owns; this file is about the real one.
const real = await vi.importActual<typeof import('../autosave-slot-ownership.ts')>('../autosave-slot-ownership.ts');

const flush = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

let locks: StrictWebLocks;
let restore: () => void;

beforeEach(() => {
  locks = new StrictWebLocks();
  restore = installWebLocks(locks);
});

afterEach(() => {
  restore();
});

describe('claimSlotOwnership', () => {
  it('is granted a free lock and is its owner until it lets go', async () => {
    const claim = real.claimSlotOwnership();
    expect(claim.state()).toBe('waiting');
    await expect(claim.decided).resolves.toBe(true);
    expect(claim.state()).toBe('owner');
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);

    claim.release();
    await flush();
    expect(claim.state()).toBe('released');
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(false);
  });

  it('queues behind the owner and is granted the lock when the owner lets go, in order', async () => {
    const first = real.claimSlotOwnership();
    const second = real.claimSlotOwnership();
    const third = real.claimSlotOwnership();
    await first.decided;
    await flush();
    expect([first.state(), second.state(), third.state()]).toEqual(['owner', 'waiting', 'waiting']);

    first.release();
    await second.decided;
    await flush();
    expect([first.state(), second.state(), third.state()]).toEqual(['released', 'owner', 'waiting']);

    second.release();
    await expect(third.decided).resolves.toBe(true);
    expect(third.state()).toBe('owner');
  });

  it('tells its listeners each change once, and stops when they stop listening', async () => {
    const owner = real.claimSlotOwnership();
    await owner.decided;
    const waiter = real.claimSlotOwnership();
    const seen: SlotOwnershipState[] = [];
    const stop = waiter.subscribe((state) => seen.push(state));
    const ignored: SlotOwnershipState[] = [];
    waiter.subscribe((state) => ignored.push(state))();

    owner.release();
    await waiter.decided;
    await flush();
    waiter.release();
    waiter.release();
    stop();

    expect(seen).toEqual(['owner', 'released']);
    expect(ignored).toEqual([]);
  });

  it('leaves the queue when it lets go while waiting: it is never granted, and the others are not held up', async () => {
    const owner = real.claimSlotOwnership();
    await owner.decided;
    const leaver = real.claimSlotOwnership();
    const next = real.claimSlotOwnership();
    await flush();
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(2);

    leaver.release();
    await expect(leaver.decided).resolves.toBe(false);
    expect(leaver.state()).toBe('released');
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(1);

    owner.release();
    await expect(next.decided).resolves.toBe(true);
    expect(leaver.state()).toBe('released');
  });

  it('hands the lock straight on when it is let go in the very turn it is granted', async () => {
    const claim = real.claimSlotOwnership();
    claim.release();
    const other = real.claimSlotOwnership();
    await expect(other.decided).resolves.toBe(true);
    expect(claim.state()).toBe('released');
    expect(other.state()).toBe('owner');
  });

  it('is granted the lock when its owner crashes, with nothing from the owner', async () => {
    const owner = real.claimSlotOwnership();
    await owner.decided;
    const next = real.claimSlotOwnership();
    await flush();
    expect(next.state()).toBe('waiting');

    locks.crash(AUTOSAVE_SLOT_LOCK_NAME);
    await expect(next.decided).resolves.toBe(true);
    expect(next.state()).toBe('owner');
  });

  it.each([
    ['Web Locks are missing', () => installWebLocks(undefined)],
    [
      'the request is refused',
      () => installWebLocks({ request: () => Promise.reject(new DOMException('x', 'SecurityError')) }),
    ],
    [
      'the request throws',
      () =>
        installWebLocks({
          request: () => {
            throw new TypeError('x');
          },
        }),
    ],
    [
      'the locks getter throws',
      () => {
        const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
        Object.defineProperty(navigator, 'locks', {
          configurable: true,
          get: () => {
            throw new DOMException('sandboxed', 'SecurityError');
          },
        });
        return () => {
          if (original) Object.defineProperty(navigator, 'locks', original);
          else Reflect.deleteProperty(navigator, 'locks');
        };
      },
    ],
  ])('is never owner when %s', async (_label, arrange) => {
    restore();
    restore = arrange();
    const claim = real.claimSlotOwnership();
    await expect(claim.decided).resolves.toBe(false);
    expect(claim.state()).toBe('unsupported');
    claim.release();
    expect(claim.state()).toBe('unsupported');
  });
});
