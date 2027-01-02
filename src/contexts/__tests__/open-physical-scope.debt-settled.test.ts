/**
 * The page tells its waiting producers when the last memory that was owed is settled by a retry (PEWORK-1672). Until then only a
 * custody ending woke them, and a retry that settles silently is not one: a producer refused for want of it would wait for an unrelated
 * owner. The notice is a hint, not an admission, and it says nothing when nothing was owed, when a retry failed, when a debt remains,
 * or when something holds the page again by the time it is told.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ImageUploadResponse } from '../useFile.tsx';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import {
  createOpenPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type OpenPhysicalScope,
} from '../open-physical-scope.ts';

/** A turn of the event loop that lets the scope's queued microtask run. */
const settleMicrotasks = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

function page() {
  const scope = createOpenPhysicalScope();
  const told: string[] = [];
  const stop = scope.watchIdle({}, () => told.push('idle'));
  return { scope, told, stop };
}

/** A receipt whose cleanup fails until `settle` is called. */
function owed(scope: OpenPhysicalScope) {
  let ok = false;
  const receipt = {};
  const attempt = vi.fn(() => ok);
  expect(scope.retire(receipt, attempt)).toBe(false);
  return {
    receipt,
    attempt,
    settle: () => {
      ok = true;
    },
    fail: () => {
      ok = false;
    },
  };
}

describe('the notice that what was owed is settled', () => {
  it('tells a watcher once, after the retry that settled the last debt, and not during it', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    expect(scope.hasUnsettledMemory()).toBe(true);
    debt.settle();

    expect(scope.retryUnsettledMemory()).toBe(false);
    expect(told, 'not inside the retry that settled it').toEqual([]);
    await settleMicrotasks();
    expect(told).toEqual(['idle']);
    expect(scope.hasUnsettledMemory()).toBe(false);
  });

  it('tells it also when the producer retries the same receipt itself', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    debt.settle();

    expect(scope.retire(debt.receipt, debt.attempt)).toBe(true);
    expect(told).toEqual([]);
    await settleMicrotasks();
    expect(told).toEqual(['idle']);
  });

  it('tells nobody for a retry that fails, however often it is retried', async () => {
    const { scope, told } = page();
    owed(scope);
    for (let round = 0; round < 3; round += 1) expect(scope.retryUnsettledMemory()).toBe(true);
    await settleMicrotasks();
    expect(told).toEqual([]);
    expect(scope.hasUnsettledMemory()).toBe(true);
  });

  it('tells nobody while a second debt is still owed, and once when the last one settles', async () => {
    const { scope, told } = page();
    const first = owed(scope);
    const second = owed(scope);

    first.settle();
    expect(scope.retryUnsettledMemory()).toBe(true);
    await settleMicrotasks();
    expect(told, 'one debt remains').toEqual([]);

    second.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();
    expect(told).toEqual(['idle']);
  });

  it('still tells when the last debt settles, though it failed before another one settled in the same sweep', async () => {
    const { scope, told } = page();
    // The sweep retries in the order the receipts were made: the one that stays owed fails first, the other settles after it.
    const stuck = owed(scope);
    const settling = owed(scope);
    settling.settle();
    expect(scope.retryUnsettledMemory()).toBe(true);
    await settleMicrotasks();
    expect(told, 'one debt remains').toEqual([]);

    stuck.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();
    expect(told, 'the last one is news').toEqual(['idle']);
  });

  it('waits for a release phase that a caller holds open, and tells once it is over', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    const endPhase = scope.beginRelease();
    debt.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);

    await settleMicrotasks();
    expect(told, 'a release callback is still executing').toEqual([]);

    endPhase();
    await settleMicrotasks();
    expect(told, 'the page said that the release is over').toEqual(['idle']);

    // The wait ended with that notice: a later release, with nothing owed, tells nobody again.
    scope.runRelease(() => 'another release');
    await settleMicrotasks();
    expect(told).toEqual(['idle']);
  });

  it('is not left waiting for a release that a reset ended, and tells the next settlement', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    const endPhase = scope.beginRelease();
    debt.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();

    resetOpenPhysicalScopeForTests(scope);
    endPhase();
    await settleMicrotasks();
    expect(told, 'the watchers went with the reset').toEqual([]);

    scope.watchIdle({}, () => told.push('after'));
    const next = owed(scope);
    next.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();
    expect(told).toEqual(['after']);
  });

  it('tells nobody when the reset comes between the settlement and the notice', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    debt.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    resetOpenPhysicalScopeForTests(scope);

    await settleMicrotasks();
    expect(told).toEqual([]);
  });

  it('tells the watchers once when the page is left with nothing owed twice in one turn', async () => {
    const { scope, told } = page();
    const first = owed(scope);
    first.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    const second = owed(scope);
    second.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);

    await settleMicrotasks();
    expect(told).toEqual(['idle']);
  });

  it('does not tell a watcher that came after a reset about a settlement from before it', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    debt.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    resetOpenPhysicalScopeForTests(scope);
    // The notice queued before the reset is still to run: a watcher installed now is not the one it was meant for.
    const later: string[] = [];
    scope.watchIdle({}, () => later.push('idle'));

    await settleMicrotasks();
    expect({ told, later }).toEqual({ told: [], later: [] });
  });

  it('tells a watcher after a reset once, by the settlement that came after it, not also by the old notice', async () => {
    const { scope } = page();
    const before = owed(scope);
    before.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    resetOpenPhysicalScopeForTests(scope);
    const later: string[] = [];
    scope.watchIdle({}, () => later.push('idle'));
    const next = owed(scope);
    next.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);

    await settleMicrotasks();
    expect(later).toEqual(['idle']);
  });

  it('lets a watcher take the page from its notice, and is told again only by what its own release ends', async () => {
    const { scope, told } = page();
    const taken: Array<boolean> = [];
    // Like a producer that asks again when it is woken: once, not on every notice its own release causes.
    scope.watchIdle({}, () => {
      if (taken.length > 0) return;
      const release = scope.holdHeavy('a woken producer');
      taken.push(release !== null);
      release?.();
    });
    const debt = owed(scope);
    debt.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);

    await settleMicrotasks();
    expect(taken[0], 'the hint admits nothing by itself, and a free page is free').toBe(true);
    // The watcher's own release ends heavy work, which the page announces as it always did: the first notice plus that one.
    expect(told).toEqual(['idle', 'idle']);
  });

  it('counts a receipt that another cleanup made while it ran as still owed', async () => {
    const { scope, told } = page();
    let inner: ReturnType<typeof owed> | null = null;
    let outerOk = false;
    const outer = {};
    expect(
      scope.retire(outer, () => {
        inner ??= owed(scope);
        return outerOk;
      })
    ).toBe(false);
    outerOk = true;
    inner!.settle();

    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();
    expect(told).toEqual(['idle']);
    expect(scope.hasUnsettledMemory()).toBe(false);
  });

  it('tells nobody for a retirement that settled at once, or for a sweep with nothing in it', async () => {
    const { scope, told } = page();
    expect(scope.retire({}, () => true)).toBe(true);
    expect(scope.retryUnsettledMemory()).toBe(false);
    expect(scope.retire({}, () => true)).toBe(true);
    await settleMicrotasks();
    expect(told).toEqual([]);
  });

  it('tells nobody for a fresh retirement that settles while an older debt is the one that was owed and already told', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    debt.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();
    expect(told).toEqual(['idle']);

    expect(scope.retire({}, () => true)).toBe(true);
    await settleMicrotasks();
    expect(told, 'the earlier news is not repeated').toEqual(['idle']);
  });

  it('counts a cleanup that throws as owed, and tells when it later settles', async () => {
    const { scope, told } = page();
    let broken = true;
    const receipt = {};
    const attempt = () => {
      if (broken) throw new Error('close failed');
      return true;
    };
    expect(scope.retire(receipt, attempt)).toBe(false);
    broken = false;

    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();
    expect(told).toEqual(['idle']);
  });

  it('says nothing when a debt of its own appears before the microtask, and tells when that one settles', async () => {
    const { scope, told } = page();
    const first = owed(scope);
    first.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    const next = owed(scope);

    await settleMicrotasks();
    expect(told, 'something is owed again').toEqual([]);

    next.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();
    expect(told).toEqual(['idle']);
  });

  it('tells once for a debt that is settled, owed again and settled within one turn', async () => {
    const { scope, told } = page();
    const first = owed(scope);
    first.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    const next = owed(scope);
    next.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);

    await settleMicrotasks();
    expect(told).toEqual(['idle']);
  });

  /** `wakes`: how many times the owner's own end tells a watcher (a custody token's release tells nobody; its lane does). */
  const OWNERS: ReadonlyArray<{ name: string; wakes: number; take: (scope: OpenPhysicalScope) => () => void }> = [
    {
      name: 'a reservation',
      wakes: 0,
      take: (scope) => {
        const token = Symbol('reservation');
        expect(scope.hold(token)).toBe(true);
        return () => scope.release(token);
      },
    },
    {
      name: 'a decode',
      wakes: 0,
      take: (scope) => {
        const token = Symbol('open');
        expect(scope.hold(token)).toBe(true);
        expect(scope.startDecoding(token, 'next.png')).toBe(true);
        return () => scope.release(token);
      },
    },
    {
      name: 'a topology command',
      wakes: 1,
      take: (scope) => {
        const owner = {};
        expect(scope.beginTopology(owner)).toBe(true);
        return () => scope.endTopology(owner);
      },
    },
    {
      name: 'heavy work',
      wakes: 1,
      take: (scope) => {
        const release = scope.holdHeavy('a filter');
        if (!release) throw new Error('setup: the heavy hold was refused');
        return () => release();
      },
    },
    {
      name: 'a semantic operation',
      wakes: 1,
      take: (scope) => {
        const result = scope.holdOperation('History');
        if (!('held' in result)) throw new Error(`setup: the operation was refused (${result.refused})`);
        return () => result.held.release();
      },
    },
  ];

  it.each(OWNERS)(
    'says nothing when $name holds the page by the time it runs; only that owner\u2019s own end can wake a waiter',
    async ({ take, wakes }) => {
      const { scope, told } = page();
      const debt = owed(scope);
      debt.settle();
      expect(scope.retryUnsettledMemory()).toBe(false);
      const end = take(scope);

      await settleMicrotasks();
      expect(told, 'the page is held: the hint is not told').toEqual([]);

      end();
      await settleMicrotasks();
      expect(told.length, "the owner's own end, and nothing else").toBe(wakes);
    }
  );

  it('says nothing inside a release callback that settles the debt, and tells once the callback has ended', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    debt.settle();
    const result = scope.runRelease(() => {
      expect(scope.retryUnsettledMemory()).toBe(false);
      return 'ran';
    });
    expect(result).toBe('ran');
    expect(told, 'not told inside or straight after the callback').toEqual([]);

    await settleMicrotasks();
    expect(told).toEqual(['idle']);
  });

  it('does not tell a watcher that was removed, and one that throws does not stop the others', async () => {
    const { scope, told, stop } = page();
    const after: string[] = [];
    scope.watchIdle({}, () => {
      throw new Error('watcher failed');
    });
    scope.watchIdle({}, () => after.push('second'));
    const sink = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const debt = owed(scope);
    debt.settle();
    stop();
    expect(scope.retryUnsettledMemory()).toBe(false);

    await settleMicrotasks();
    expect(told, 'the removed watcher is not told').toEqual([]);
    expect(after, 'a failing watcher does not strand the next').toEqual(['second']);
    expect(sink).toHaveBeenCalled();
    sink.mockRestore();
  });

  it('is not an admission: a producer it wakes is still refused while anything holds the page', async () => {
    const { scope, told } = page();
    const debt = owed(scope);
    debt.settle();
    expect(scope.retryUnsettledMemory()).toBe(false);
    await settleMicrotasks();
    expect(told).toEqual(['idle']);

    const release = scope.holdHeavy('first');
    expect(release).not.toBeNull();
    expect(scope.holdHeavy('second')).toBeNull();
    release!();
  });

  // The page's own Open lane, not a raw release of a token: the lane tells the page when its custody really ends, which is what wakes a
  // producer that was refused while an Open decoded and while memory was owed, after the debt's own notice had nothing to tell.
  it('is woken once by the real Open lane ending, when the debt settled while it decoded', async () => {
    const { scope, told } = page();
    let settle!: (response: ImageUploadResponse) => void;
    const decode = vi.fn(
      () =>
        new Promise<ImageUploadResponse>((resolve) => {
          settle = resolve;
        })
    );
    const lane = createOpenDecodeLane(
      decode,
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() },
      scope
    );
    lane.mount();
    const pending = lane.enter(new File(['pending'], 'external.png'), () => true);
    try {
      expect(scope.decoding()).toBe('external.png');
      // The debt comes while the decode holds the page (an Open is refused for want of memory it is already owed).
      const debt = owed(scope);
      debt.settle();
      expect(scope.retryUnsettledMemory()).toBe(false);
      await settleMicrotasks();
      expect(told, 'the decode still holds the page: the settlement has nobody to wake').toEqual([]);

      settle({ image: { removeAttribute: vi.fn() } } as unknown as ImageUploadResponse);
      const claim = await pending;
      claim?.release('refused');
      await settleMicrotasks();
      expect(scope.decoding()).toBeNull();
      expect(told, "the lane's own end wakes it, once").toEqual(['idle']);
    } finally {
      lane.unmount();
    }
  });
});
