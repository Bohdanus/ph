/**
 * PEWORK-1504, PEWORK-1642: the custody is handed on even when a step around it throws.
 *
 * A notice callback, or freeing a layered result whose canvas cannot be resized, throws while the custody is taken, refused or
 * released. Neither has a known trigger today (the shipped callbacks set React state, and freeing a canvas sets two numbers),
 * so this is hardening. The custody is assigned before any notice is made, so a notice that throws or re-enters finds it
 * taken and cannot strand it.
 *
 * Fails if: a later command is refused for ever after such a throw, a command that was refused is told it was taken, or a
 * throwing notice changes who holds the custody. A canvas or a layer that could not be freed is not forgotten (PEWORK-1747): the
 * next producer is refused while that memory is not confirmed freed, and admitted once a new try confirms it.
 */
import { describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, type OpenClaim } from '../open-decode-lane.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });
const throws = () => {
  throw new Error('the notice failed');
};

function rig(reports: Partial<Record<'dropped' | 'busy' | 'started' | 'idle', (...args: never[]) => void>> = {}) {
  const started: string[] = [];
  const results: Array<{ resolve: (data: ImageUploadResponse) => void; reject: (error: unknown) => void }> = [];
  const lane = createOpenDecodeLane(
    (chosen) =>
      new Promise<ImageUploadResponse>((resolve, reject) => {
        started.push(chosen.name);
        results.push({ resolve, reject });
      }),
    { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), ...reports } as never
  );
  return { lane, started, results };
}

async function claimFirst(
  lane: ReturnType<typeof rig>['lane'],
  results: ReturnType<typeof rig>['results'],
  data: ImageUploadResponse
) {
  let claim: OpenClaim | null = null;
  void lane.enter(file('a.png'), () => true).then((granted) => (claim = granted));
  results[0].resolve(data);
  await flush();
  return claim as OpenClaim | null;
}

describe('the custody survives a throw around it', () => {
  it('a notice that throws when a command starts still leaves that command holding the custody it took', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { lane, started } = rig({ started: throws });

    const reservation = lane.reserve();
    expect(reservation).not.toBeNull();
    // Taken, so a second command is refused and the first still decodes.
    expect(lane.reserve()).toBeNull();
    void lane.enter(file('a.png'), () => true, reservation);
    expect(started).toEqual(['a.png']);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('a notice that throws when a command is refused does not change who holds the custody', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { lane, started, results } = rig({ busy: throws });
    const first = lane.reserve();

    expect(lane.reserve()).toBeNull();
    await expect(lane.enter(file('b.png'), () => true)).resolves.toBeNull();
    expect(started).toEqual([]);

    let claim: OpenClaim | null = null;
    void lane.enter(file('a.png'), () => true, first).then((granted) => (claim = granted));
    results[0].resolve({ fileName: 'a.png', image: {} } as never);
    await flush();
    expect(claim).not.toBeNull();
    (claim as unknown as OpenClaim).release();
    expect(lane.reserve()).not.toBeNull();
    error.mockRestore();
  });

  it('a notice that throws when the custody ends does not keep it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { lane } = rig({ idle: throws });
    const reservation = lane.reserve();

    reservation!.release();

    expect(error).toHaveBeenCalled();
    expect(lane.reserve()).not.toBeNull();
    error.mockRestore();
  });

  it('a notice that throws for a file that is no longer wanted still gives the custody back', async () => {
    const { lane, started } = rig({ dropped: throws });
    const reservation = lane.reserve();

    expect(() => lane.enter(file('a.png'), () => false, reservation)).toThrow('the notice failed');

    // The next command is not refused for ever, and decodes.
    void lane.enter(file('b.png'), () => true);
    expect(started).toEqual(['b.png']);
  });

  it('a question about the file that throws gives the custody back, with or without a hold', async () => {
    const { lane, started } = rig();
    const reservation = lane.reserve();

    expect(() => lane.enter(file('a.png'), throws, reservation)).toThrow('the notice failed');
    expect(() => lane.enter(file('b.png'), throws)).toThrow('the notice failed');

    // Neither left the custody behind: the next command is admitted and decodes.
    void lane.enter(file('c.png'), () => true);
    expect(started).toEqual(['c.png']);
  });

  it('a callback that asks for the custody while it is being taken finds it taken', async () => {
    let inner: unknown = 'unset';
    const made = rig({
      started: (() => {
        inner = made.lane.reserve();
      }) as never,
    });
    const { lane } = made;

    const reservation = lane.reserve();

    expect(reservation).not.toBeNull();
    expect(inner).toBeNull();
    void lane.enter(file('a.png'), () => true, reservation);
    expect(made.started).toEqual(['a.png']);
  });

  it('a question about the file that asks for the custody finds it held by the very command asking', async () => {
    const { lane, started } = rig();
    const reservation = lane.reserve();
    let inner: unknown = 'unset';

    void lane.enter(
      file('a.png'),
      () => {
        inner = lane.reserve();
        return true;
      },
      reservation
    );

    expect(inner).toBeNull();
    expect(started).toEqual(['a.png']);
  });

  it('a notice that throws for a load that failed still gives the custody back', async () => {
    const { lane, started, results } = rig({ dropped: throws });
    const first = lane.enter(file('a.png'), () => true);
    results[0].reject(new Error('bad file'));

    await expect(first).rejects.toThrow('the notice failed');

    void lane.enter(file('b.png'), () => true);
    expect(started).toEqual(['a.png', 'b.png']);
  });

  it('a layered result whose canvas cannot be freed still gives the custody back, frees the others, and does not throw', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { lane, started, results } = rig();
    const sides: string[] = [];
    let cannotResize = true;
    let stubbornWidth = 1;
    let stubbornHeight = 1;
    const stubborn = {
      getContext: () => null,
      get height() {
        return stubbornHeight;
      },
      set height(value: number) {
        sides.push('stubborn height');
        stubbornHeight = value;
      },
      get width() {
        return stubbornWidth;
      },
      set width(value: number) {
        if (cannotResize) throw new Error('cannot resize');
        stubbornWidth = value;
      },
    };
    const after = {
      getContext: () => null,
      width: 1,
      height: 1,
    };
    const claim = await claimFirst(lane, results, {
      fileName: 'a.psd',
      document: { layers: { one: { bitmap: stubborn }, two: { bitmap: after } } },
    } as never);
    // The provider goes away while the result is held: the claim neither asks nor allows anything any more.
    lane.unmount();
    expect(claim!.guard().isCurrent()).toBe(false);
    expect(() => claim!.release()).not.toThrow();

    // The side that could not be reset did not stop the other side, or the next canvas.
    expect(sides).toEqual(['stubborn height']);
    expect([after.width, after.height]).toEqual([0, 0]);

    // The canvas that would not reset is not confirmed freed, so no file is decoded beside it, however often it is asked...
    lane.mount();
    void lane.enter(file('b.png'), () => true);
    void lane.enter(file('b.png'), () => true);
    expect(started).toEqual(['a.png']);
    // ...and the first command after it can be reset is admitted: the refusal is not for ever.
    cannotResize = false;
    void lane.enter(file('b.png'), () => true);
    expect(started).toEqual(['a.png', 'b.png']);
    expect([stubborn.width, stubborn.height]).toEqual([0, 0]);
    error.mockRestore();
  });

  it('a layer whose bitmap cannot be read does not stop the others being freed or the custody being handed on', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { lane, started, results } = rig();
    const after = { getContext: () => null, width: 1, height: 1 };
    let readable = false;
    const late = { getContext: () => null, width: 1, height: 1 };
    const unreadable = {
      get bitmap(): typeof late {
        if (!readable) throw new Error('unreadable');
        return late;
      },
    };
    const claim = await claimFirst(lane, results, {
      fileName: 'a.psd',
      document: { layers: { one: unreadable, two: { bitmap: after } } },
    } as never);
    lane.unmount();
    expect(claim!.guard().isCurrent()).toBe(false);

    expect(() => claim!.release()).not.toThrow();

    expect([after.width, after.height]).toEqual([0, 0]);
    // A layer that cannot be read may still hold a canvas, so nothing is decoded beside it until it can be read and freed.
    lane.mount();
    void lane.enter(file('b.png'), () => true);
    expect(started).toEqual(['a.png']);
    readable = true;
    void lane.enter(file('b.png'), () => true);
    expect(started).toEqual(['a.png', 'b.png']);
    expect([late.width, late.height]).toEqual([0, 0]);
    error.mockRestore();
  });
});
