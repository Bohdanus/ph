/**
 * PEWORK-1504 open defect: the custody is handed on only after steps that can throw.
 *
 * `release()` of a refused claim frees the decoded data and names the file BEFORE it hands the custody to the waiting
 * file; the branch of `run()` for a load that finished after being replaced does the same. A throw in either step
 * (a notice callback, or freeing a layered result whose canvas cannot be resized) leaves the custody held for the life
 * of the page: the waiting file and every later Open or drop wait behind a load that has already ended.
 *
 * Neither throw has a known trigger today (the shipped callbacks set React state, and freeing a canvas sets two numbers),
 * so this is hardening; but the rule "a throw in a callback cannot wedge the lane" is not met. These two tests state the
 * rule and are marked `it.fails` so they turn green-by-failure today and fail loudly the day the lane is fixed (remove the
 * `.fails` then).
 *
 * Fails (as an expected failure) if: a later file never starts after the custody holder threw while being released.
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

describe('the custody survives a throw while it is handed on (open defect)', () => {
  it.fails(
    'a notice that throws while a refused claim is released does not keep the next file waiting for ever',
    async () => {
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
    }
  );

  it.fails('a layered result whose canvas cannot be freed does not keep the next file waiting for ever', async () => {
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
});
