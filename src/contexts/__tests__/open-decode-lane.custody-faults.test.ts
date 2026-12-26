/**
 * PEWORK-1504: the custody is handed on even when a step before the hand-off throws.
 *
 * A notice callback, or freeing a layered result whose canvas cannot be resized, throws while the custody holder is
 * released or a replaced load is thrown away. Neither has a known trigger today (the shipped callbacks set React state,
 * and freeing a canvas sets two numbers), so this is hardening.
 *
 * Fails if: a later file never starts after such a throw, or the waiting request is never settled.
 */
import { describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, type OpenClaim } from '../open-decode-lane.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });

function rig(reports: Partial<Record<'dropped' | 'waiting' | 'stuck' | 'started', (...args: never[]) => void>> = {}) {
  const started: string[] = [];
  const results: Array<(data: ImageUploadResponse) => void> = [];
  const lane = createOpenDecodeLane(
    (chosen) =>
      new Promise<ImageUploadResponse>((resolve) => {
        started.push(chosen.name);
        results.push(resolve);
      }),
    { dropped: vi.fn(), waiting: vi.fn(), stuck: vi.fn(), started: vi.fn(), ...reports } as never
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
  results[0](data);
  await flush();
  return claim as OpenClaim | null;
}

describe('the custody survives a throw while it is handed on', () => {
  it('a notice that throws while a refused claim is released does not keep the next file waiting for ever', async () => {
    const { lane, started, results } = rig({
      dropped: () => {
        throw new Error('the notice failed');
      },
    });
    const claim = await claimFirst(lane, results, {
      fileName: 'a.png',
      image: { removeAttribute: vi.fn() },
    } as never);
    void lane.enter(file('b.png'), () => true);
    expect(claim!.guard().isCurrent()).toBe(false);
    try {
      claim!.release();
    } catch {
      // the throw reaches the caller; the lane must still hand the custody on
    }
    await flush();
    expect(started).toEqual(['a.png', 'b.png']);
  });

  it('a layered result whose canvas cannot be freed does not keep the next file waiting for ever', async () => {
    const { lane, started, results } = rig();
    const stubborn = {
      getContext: () => null,
      height: 1,
      get width() {
        return 1;
      },
      set width(_value: number) {
        throw new Error('cannot resize');
      },
    };
    const claim = await claimFirst(lane, results, {
      fileName: 'a.psd',
      document: { layers: { one: { bitmap: stubborn } } },
    } as never);
    void lane.enter(file('b.png'), () => true);
    expect(claim!.guard().isCurrent()).toBe(false);
    try {
      claim!.release();
    } catch {
      // the throw reaches the caller; the lane must still hand the custody on
    }
    await flush();
    expect(started).toEqual(['a.png', 'b.png']);
  });

  it('a notice that throws for a load that finished after being replaced still starts the next file', async () => {
    const { lane, started, results } = rig({
      dropped: () => {
        throw new Error('the notice failed');
      },
    });
    const first = lane.enter(file('a.png'), () => true);
    void lane.enter(file('b.png'), () => true);
    results[0]({ fileName: 'a.png', image: { removeAttribute: vi.fn() } } as never);
    await expect(first).rejects.toThrow('the notice failed');
    await flush();
    expect(started).toEqual(['a.png', 'b.png']);
  });

  it('a notice that throws as the custody passes does not lose the waiting file', async () => {
    const { lane, started, results } = rig({
      waiting: ((name: string | null) => {
        if (name === null) throw new Error('the notice failed');
      }) as never,
    });
    const claim = await claimFirst(lane, results, { fileName: 'a.png', image: {} } as never);
    let granted: OpenClaim | null = null;
    void lane.enter(file('b.png'), () => true).then((next) => (granted = next));
    expect(() => claim!.release()).toThrow('the notice failed');
    expect(started).toEqual(['a.png', 'b.png']);
    results[1]({ fileName: 'b.png', image: {} } as never);
    await flush();
    expect(granted).not.toBeNull();
  });
});
