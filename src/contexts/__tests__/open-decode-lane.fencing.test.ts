/**
 * PEWORK-1642: a command's hold belongs to the hold it took and to the lifetime it was taken in.
 *
 * A callback the lane runs for a command (the question whether the file is still wanted, the notice that a command started)
 * may give the hold back, replace it, or unmount and mount the lane again. The command that asked must then neither start a
 * decode over the custody another command now holds, nor be admitted on a hold that is no longer its own. A provider that was
 * torn down and mounted again is a new one: what the old one began is never current again, although its decode keeps the
 * physical custody until it has ended.
 *
 * Fails if: a decode starts for a hold that was replaced, a stale handle ends or hijacks another command's custody, or a
 * decode that began before an unmount hands out a current claim after a remount.
 */
import { describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, type OpenClaim, type OpenReservation } from '../open-decode-lane.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });

type Reports = Partial<Record<'dropped' | 'busy' | 'started' | 'idle', (...args: never[]) => void>>;

function rig(reports: Reports = {}) {
  const started: string[] = [];
  const results = new Map<string, { resolve: (data: ImageUploadResponse) => void; reject: (error: unknown) => void }>();
  const predicates = new Map<string, () => boolean>();
  const lane = createOpenDecodeLane(
    (chosen, isWanted) =>
      new Promise<ImageUploadResponse>((resolve, reject) => {
        started.push(chosen.name);
        predicates.set(chosen.name, isWanted);
        results.set(chosen.name, { resolve, reject });
      }),
    { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), ...reports } as never
  );
  return { lane, started, results, predicates };
}

const image = () => {
  const removeAttribute = vi.fn();
  return { data: { image: { removeAttribute } } as unknown as ImageUploadResponse, removeAttribute };
};

/** The custody is free exactly when a new command can take it. */
const isFree = (lane: ReturnType<typeof rig>['lane']) => {
  const hold = lane.reserve();
  hold?.release();
  return hold !== null;
};

describe('a question about the file that gives the hold back', () => {
  it('starts no decode when it also lets another command take the custody, and that command is not disturbed', async () => {
    const { lane, started, results } = rig();
    const first = lane.reserve()!;
    let second: Promise<OpenClaim | null> | undefined;
    let secondHold = null as OpenReservation | null;

    const outcome = await lane.enter(
      file('a.png'),
      () => {
        first.release();
        secondHold = lane.reserve();
        second = lane.enter(file('b.png'), () => true, secondHold);
        return true;
      },
      first
    );

    expect(outcome).toBeNull();
    expect(started).toEqual(['b.png']);
    const taken = image();
    results.get('b.png')!.resolve(taken.data);
    const claim = (await second)!;
    expect(claim.guard().isCurrent()).toBe(true);
    // The first command's handle is stale: releasing it again changes nothing for the second.
    first.release();
    secondHold!.release();
    expect(lane.reserve()).toBeNull();
    claim.release();
    expect(isFree(lane)).toBe(true);
  });

  it('starts no decode when it gives the hold back and returns, and leaves the custody free', async () => {
    const { lane, started } = rig();
    const hold = lane.reserve()!;

    const outcome = await lane.enter(
      file('a.png'),
      () => {
        hold.release();
        return true;
      },
      hold
    );

    expect(outcome).toBeNull();
    expect(started).toEqual([]);
    expect(isFree(lane)).toBe(true);
  });

  it('starts no decode when it unmounts and mounts the lane, and the new lifetime owns a free custody', async () => {
    const { lane, started } = rig();
    const hold = lane.reserve()!;

    const outcome = await lane.enter(
      file('a.png'),
      () => {
        lane.unmount();
        lane.mount();
        return true;
      },
      hold
    );

    expect(outcome).toBeNull();
    expect(started).toEqual([]);
    expect(isFree(lane)).toBe(true);
  });

  it('is told nothing about a file it was refused for when it gave the hold back and said no', async () => {
    const dropped = vi.fn();
    const { lane, started } = rig({ dropped });
    const hold = lane.reserve()!;

    const outcome = await lane.enter(
      file('a.png'),
      () => {
        hold.release();
        return false;
      },
      hold
    );

    expect(outcome).toBeNull();
    expect(started).toEqual([]);
    expect(dropped).not.toHaveBeenCalled();
  });

  it('decodes once when it enters again with its own hold from inside the question', async () => {
    const { lane, started, results } = rig();
    const hold = lane.reserve()!;
    let calls = 0;
    let inner: Promise<OpenClaim | null> | undefined;

    const outer = lane.enter(
      file('a.png'),
      () => {
        calls += 1;
        if (calls === 1) inner = lane.enter(file('a.png'), () => true, hold);
        return true;
      },
      hold
    );

    expect(started).toEqual(['a.png']);
    results.get('a.png')!.resolve(image().data);
    const granted = await Promise.all([outer, inner!]);
    expect(granted.filter((claim) => claim !== null)).toHaveLength(1);
  });
});

describe('a notice that a command started', () => {
  it('does not admit a command whose hold the notice ended, and does not disturb the one that took it over', async () => {
    let inner: OpenReservation | null | undefined;
    let calls = 0;
    const made = rig({
      started: (() => {
        calls += 1;
        if (calls > 1) return;
        made.lane.unmount();
        made.lane.mount();
        inner = made.lane.reserve();
      }) as never,
    });
    const { lane } = made;

    const outer = lane.reserve();

    // The command that asked is not admitted; the one the notice made is, and holds the custody.
    expect(outer).toBeNull();
    expect(inner).not.toBeNull();
    expect(lane.reserve()).toBeNull();
    void lane.enter(file('b.png'), () => true, inner);
    expect(made.started).toEqual(['b.png']);
  });
});

describe('a provider that was unmounted and mounted again', () => {
  it('keeps the physical custody of a decode that began before, and discards its result', async () => {
    const { lane, started, results } = rig();
    const old = lane.enter(file('a.png'), () => true);
    expect(started).toEqual(['a.png']);

    lane.unmount();
    lane.mount();
    // The old decode still runs: a new command is refused, not run beside it.
    expect(lane.reserve()).toBeNull();
    void lane.enter(file('b.png'), () => true);
    expect(started).toEqual(['a.png']);

    const taken = image();
    results.get('a.png')!.resolve(taken.data);
    expect(await old).toBeNull();
    expect(taken.removeAttribute).toHaveBeenCalledWith('src');
    expect(isFree(lane)).toBe(true);
  });

  it('gets no notice about a failed decode of the old lifetime, and its custody is given back', async () => {
    const dropped = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { lane, results } = rig({ dropped });
      const old = lane.enter(file('a.png'), () => true);

      lane.unmount();
      lane.mount();
      results.get('a.png')!.reject(new Error('decode failed'));

      expect(await old).toBeNull();
      expect(dropped).not.toHaveBeenCalled();
      expect(isFree(lane)).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it('refuses a claim that was handed out before, and frees what it holds when it is released', async () => {
    const { lane, results } = rig();
    const taken = image();
    const pending = lane.enter(file('a.png'), () => true);
    results.get('a.png')!.resolve(taken.data);
    await flush();
    const claim = (await pending)!;
    expect(claim.guard().isCurrent()).toBe(true);

    lane.unmount();
    lane.mount();

    const guard = claim.guard();
    expect(guard.isCurrent()).toBe(false);
    expect(await guard.renew()).toBe(false);
    // The custody is still the old one's until it is released.
    expect(lane.reserve()).toBeNull();
    claim.release();
    expect(taken.removeAttribute).toHaveBeenCalledWith('src');
    expect(isFree(lane)).toBe(true);
  });

  it('is admitted again once the old decode has ended', async () => {
    const { lane, started, results } = rig();
    const old = lane.enter(file('a.png'), () => true);
    lane.unmount();
    lane.mount();
    results.get('a.png')!.resolve(image().data);
    await old;

    void lane.enter(file('b.png'), () => true);
    expect(started).toEqual(['a.png', 'b.png']);
  });
});

describe('a hold knows its own lifetime (PEWORK-1672, PEMSG-7510)', () => {
  it('is live while it is the custody, and never again once it was given back', () => {
    const { lane } = rig();
    const own = lane.reserve()!;
    expect(own.isLive()).toBe(true);
    own.release();
    expect(own.isLive()).toBe(false);
    // Asking it changed nothing: the custody is free and the next command takes it.
    expect(isFree(lane)).toBe(true);
  });

  it('stays live through the decode its file started, and ends with the claim', async () => {
    const { lane, results } = rig();
    const own = lane.reserve()!;
    const entering = lane.enter(file('a.png'), () => true, own);
    await flush();
    expect(own.isLive()).toBe(true);
    results.get('a.png')!.resolve(image().data);
    const claim = (await entering)!;
    expect(own.isLive()).toBe(true);
    claim.release();
    expect(own.isLive()).toBe(false);
  });

  it('is false once the lane was torn down while its file decodes, though that decode keeps the physical custody', async () => {
    const { lane, results } = rig();
    const own = lane.reserve()!;
    void lane.enter(file('a.png'), () => true, own);
    await flush();
    expect(own.isLive()).toBe(true);

    lane.unmount();
    lane.mount();

    expect(own.isLive()).toBe(false);
    // The decode is still running, so the custody is still taken: another command is refused until it ends.
    expect(isFree(lane)).toBe(false);
    results.get('a.png')!.resolve(image().data);
    await flush();
    expect(isFree(lane)).toBe(true);
  });

  it('is false once the lane was torn down, even after a remount, and a stale release ends nothing of the next hold', () => {
    const { lane } = rig();
    const old = lane.reserve()!;
    lane.unmount();
    expect(old.isLive()).toBe(false);
    lane.mount();
    expect(old.isLive()).toBe(false);

    const fresh = lane.reserve()!;
    expect(fresh.isLive()).toBe(true);
    old.release();
    expect(old.isLive()).toBe(false);
    expect(fresh.isLive()).toBe(true);
    expect(isFree(lane)).toBe(false);
    fresh.release();
    expect(isFree(lane)).toBe(true);
  });

  it('is false for a hold that another command replaced, and true only for the replacement', () => {
    const { lane } = rig();
    const first = lane.reserve()!;
    first.release();
    const second = lane.reserve()!;
    expect(first.isLive()).toBe(false);
    expect(second.isLive()).toBe(true);
  });
});

describe('holds', () => {
  // PEWORK-1642 (PEMSG-7138): the picker API asks the lane whether a handle is the live hold before it touches anything.
  it('is true only for the live reserved hold of the running lifetime', () => {
    const { lane } = rig();
    const own = lane.reserve()!;
    expect(lane.holds(own)).toBe(true);
    own.release();
    expect(lane.holds(own)).toBe(false);
  });

  const noop = (): void => undefined;
  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['null', null],
    ['an arbitrary object', { release: noop }],
    ['an object with a forged token and lifetime', { release: noop, token: Symbol('forged'), born: 0 }],
    ['an object whose token is not a symbol', { release: noop, token: 'open-custody', born: 0 }],
  ])('is false for %s, on an idle lane and beside a live hold', (_name, handle) => {
    const { lane } = rig();
    expect(lane.holds(handle as OpenReservation | null | undefined)).toBe(false);
    const own = lane.reserve()!;
    expect(lane.holds(handle as OpenReservation | null | undefined)).toBe(false);
    expect(lane.holds(own)).toBe(true);
  });

  it('is false once a file took the hold over, and again true for a later hold only', async () => {
    const { lane, started } = rig();
    const own = lane.reserve()!;
    void lane.enter(file('a.png'), () => true, own);
    await flush();
    expect(started).toEqual(['a.png']);
    expect(lane.holds(own)).toBe(false);
  });

  it('is false for a handle of another lane, and for one from before an unmount even after a remount', () => {
    const { lane } = rig();
    const other = rig().lane;
    const foreign = other.reserve()!;
    expect(lane.holds(foreign)).toBe(false);

    const old = lane.reserve()!;
    lane.unmount();
    expect(lane.holds(old)).toBe(false);
    lane.mount();
    expect(lane.holds(old)).toBe(false);
    const fresh = lane.reserve()!;
    expect(lane.holds(fresh)).toBe(true);
    expect(lane.holds(old)).toBe(false);
  });

  it('is false for a hold that another command replaced', () => {
    const { lane } = rig();
    const first = lane.reserve()!;
    first.release();
    const second = lane.reserve()!;
    expect(lane.holds(first)).toBe(false);
    expect(lane.holds(second)).toBe(true);
  });
});

describe('begin: a command that decodes by itself turns its hold into the decode custody', () => {
  it('names the file in the refusal notices, keeps the custody until its function is called, and ends it exactly once', () => {
    const busy = vi.fn();
    const idle = vi.fn();
    const { lane } = rig({ busy, idle });
    const hold = lane.reserve()!;

    const settle = lane.begin(hold, 'photo.png');

    expect(settle).toBeTypeOf('function');
    expect(lane.reserve()).toBeNull();
    expect(busy).toHaveBeenLastCalledWith('photo.png', false);
    // A hold that was turned into a decode is no longer a hold: giving it back ends nothing, and it cannot begin again.
    hold.release();
    expect(isFree(lane)).toBe(false);
    expect(lane.holds(hold)).toBe(false);
    expect(lane.begin(hold, 'again.png')).toBeNull();
    expect(idle).not.toHaveBeenCalled();

    settle!();
    expect(isFree(lane)).toBe(true);
    // Late and repeated calls end nothing of whoever holds the custody now.
    const next = lane.reserve()!;
    settle!();
    expect(isFree(lane)).toBe(false);
    next.release();
    expect(isFree(lane)).toBe(true);
  });

  it('keeps the custody when the lane is unmounted, and the stale function still ends nothing of a newer owner', () => {
    const { lane } = rig();
    const hold = lane.reserve()!;
    const settle = lane.begin(hold, 'photo.png')!;

    lane.unmount();
    lane.mount();
    // The physical work has not ended, so no command is admitted over it.
    expect(isFree(lane)).toBe(false);

    settle();
    const fresh = lane.reserve()!;
    expect(fresh).not.toBeNull();
    settle();
    expect(isFree(lane)).toBe(false);
    fresh.release();
  });

  it.each([
    [
      'one given back',
      (lane: ReturnType<typeof rig>['lane']) => {
        const hold = lane.reserve()!;
        hold.release();
        return hold;
      },
    ],
    [
      'one from an unmounted lifetime',
      (lane: ReturnType<typeof rig>['lane']) => {
        const hold = lane.reserve()!;
        lane.unmount();
        lane.mount();
        return hold;
      },
    ],
    [
      'one that entered a decode',
      (lane: ReturnType<typeof rig>['lane']) => {
        const hold = lane.reserve()!;
        void lane.enter(file('a.png'), () => true, hold);
        return hold;
      },
    ],
    ['an absent one', () => null],
    ['a forged one', () => ({ release: () => undefined, token: Symbol('x'), born: 0 }) as unknown as OpenReservation],
  ])('starts nothing for %s', (_name, make) => {
    const { lane } = rig();
    const handle = make(lane);
    const before = isFree(lane);

    expect(lane.begin(handle, 'photo.png')).toBeNull();

    expect(isFree(lane)).toBe(before);
  });

  it('does not take over a hold that another command has since replaced', () => {
    const { lane } = rig();
    const first = lane.reserve()!;
    first.release();
    const second = lane.reserve()!;

    expect(lane.begin(first, 'stale.png')).toBeNull();
    expect(lane.holds(second)).toBe(true);
    second.release();
  });
});

describe('the predicate the decoder is given', () => {
  // PEWORK-1642 (PEMSG-7147): the decoder asks it before each expensive step, so a file whose sniff, import or read was still
  // running when the provider went away spends nothing more. The physical custody stays with the decode until it ends.
  it('is true while the lifetime the decode began in runs, and false after an unmount, even after a remount', async () => {
    const { lane, started, predicates } = rig();
    const decoding = lane.enter(file('a.png'), () => true);
    await flush();
    expect(started).toEqual(['a.png']);
    const isWanted = predicates.get('a.png')!;
    expect(isWanted()).toBe(true);

    lane.unmount();
    expect(isWanted()).toBe(false);
    lane.mount();
    expect(isWanted()).toBe(false);
    // The old decode still holds the physical custody, so nothing else decodes beside it.
    expect(lane.reserve()).toBeNull();
    void decoding;
  });

  it('is its own for each decode: a later lifetime is not stopped by an earlier one ending', async () => {
    const { lane, started, results, predicates } = rig();
    void lane.enter(file('a.png'), () => true);
    await flush();
    lane.unmount();
    lane.mount();
    results.get('a.png')!.resolve(image().data);
    await flush();

    void lane.enter(file('b.png'), () => true);
    await flush();
    expect(started).toEqual(['a.png', 'b.png']);
    expect(predicates.get('a.png')!()).toBe(false);
    expect(predicates.get('b.png')!()).toBe(true);
  });
});
