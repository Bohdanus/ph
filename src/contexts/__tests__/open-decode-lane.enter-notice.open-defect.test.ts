/**
 * TRIPWIRES for an open defect in how the lane treats a notice that throws while a file is put in the queue (PEWORK-1504).
 * Each `it.fails` passes while the defect is open and starts failing when it is fixed: then remove the `.fails` and keep the
 * test as the regression test.
 *
 * The notice that says a file is waiting, and the one that says it has waited too long, are called inside the promise that
 * `enter` returns, after the request is already queued. A throw from either rejects the request, so its caller is told the
 * open failed, yet the file stays queued. When the load in front of it ends the file is decoded, its claim is handed to a
 * promise that is already rejected, and nobody can release it: no later file is ever decoded. The neighbouring notices (a
 * refused claim named, a replaced load named, an overtaken file named, the waiting notice cleared) are covered by the
 * custody-faults file; these two are not.
 *
 * Neither throw has a known trigger today: the shipped callbacks set React state. The tests state only that a file chosen
 * later still opens once the earlier ones have ended, whichever way the lane settles the file whose notice threw.
 *
 * Fails (as an expected failure) if: a later file never starts after the earlier ones have settled and been released.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, OPEN_STUCK_AFTER_MS, type OpenClaim } from '../open-decode-lane.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });

function rig(reports: { waiting?: (name: string | null) => void; stuck?: (name: string) => void }) {
  const started: string[] = [];
  const results: Array<(data: ImageUploadResponse) => void> = [];
  const lane = createOpenDecodeLane(
    (chosen) =>
      new Promise<ImageUploadResponse>((resolve) => {
        started.push(chosen.name);
        results.push(resolve);
      }),
    { dropped: () => undefined, waiting: () => undefined, stuck: () => undefined, started: () => undefined, ...reports }
  );
  const claims: OpenClaim[] = [];
  const enter = (name: string) => {
    void lane
      .enter(file(name), () => true)
      .then(
        (claim) => claim && claims.push(claim),
        () => undefined
      );
  };
  /** Settles the decode that is running and releases every claim handed out, as the open does once it has published. */
  const finishRunning = async () => {
    results.at(-1)?.({ fileName: 'x', image: {} } as never);
    await flush();
    for (const claim of claims.splice(0)) claim.release();
    await flush();
  };
  return { lane, started, enter, finishRunning };
}

describe('a notice that throws while a file is queued (open defect)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.fails('the waiting notice that throws does not keep every later file from opening', async () => {
    const { started, enter, finishRunning } = rig({
      waiting: (name) => {
        if (name !== null) throw new Error('the notice failed');
      },
    });
    enter('a.png');
    await finishRunning();
    // a.png has ended and been released. Now a file chosen while another one is loading:
    enter('b.png');
    enter('c.png');
    await finishRunning();
    await finishRunning();
    enter('d.png');
    await flush();
    expect(started).toContain('d.png');
  });

  it.fails('the overdue notice that throws does not keep every later file from opening', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let calls = 0;
    const { started, enter, finishRunning } = rig({
      stuck: () => {
        calls += 1;
        if (calls === 2) throw new Error('the notice failed');
      },
    });
    enter('a.png');
    enter('b.png');
    // The first notice that the wait is long comes from the clock; the second, when another file is chosen, throws.
    await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS);
    enter('c.png');
    await flush();
    await finishRunning();
    await finishRunning();
    await finishRunning();
    enter('d.png');
    await flush();
    expect(started).toContain('d.png');
  });
});
