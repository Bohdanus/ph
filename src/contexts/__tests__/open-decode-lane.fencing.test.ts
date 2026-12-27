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
  const lane = createOpenDecodeLane(
    (chosen) =>
      new Promise<ImageUploadResponse>((resolve, reject) => {
        started.push(chosen.name);
        results.set(chosen.name, { resolve, reject });
      }),
    { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), ...reports } as never
  );
  return { lane, started, results };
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
