/**
 * OPEN DEFECT (PEWORK-1413, the owner's stated residual, found again in review): `execute` does not check the operation
 * it is given. The worker's parser refuses one it cannot read (a gain that is not a finite number, an unknown kind) and
 * answers with an error that names no operation; a ready client ignores such an error, and it has no timer of its own for
 * an operation, so the operation stays pending for good and holds its slot and its bytes. Before the bounds this only
 * leaked memory; with `maxPending` pending operations it locks the client out: every later request is `queue-full` until
 * the owner calls `restart()`. `renew()` cannot help, since it refuses while anything is pending.
 *
 * The same lock-out follows from a post that throws (the leaked entry has a tripwire in the transport-failure test); the
 * last test here pins that consequence of the bound.
 *
 * `it.fails` marks the defect as known: each of those tests PASSES while the defect exists and FAILS when it is fixed (for
 * example `execute` returning an `invalid-request` outcome, or throwing, before it posts), which is the moment to turn them
 * into plain `it` and rename this file. The controls pass today and keep passing. Lives under src/, so no meta-test
 * registration is needed.
 */
import { describe, expect, it } from 'vitest';

import { type RenderClientOptions, RenderClient } from '../render-client';
import { createLoopback, type Loopback } from './loopback';

const invert = { kind: 'invert-rgb' } as const;
const tile = () => ({ width: 1, height: 1, pixels: new Float32Array([0.25, 0.5, 0.75, 1]) });
const unreadable = { kind: 'gain-rgb', gain: Number.NaN } as const;

async function ready(options: Partial<RenderClientOptions> = {}, failPosts?: () => boolean) {
  const workers: Loopback[] = [];
  const client = new RenderClient({
    sessionId: 's1',
    documentId: 'd1',
    createWorker: () => {
      const lb = createLoopback();
      const post = lb.postMessage.bind(lb);
      lb.postMessage = (message, transfer) => {
        if (failPosts?.() && message.type === 'execute') throw new Error('DataCloneError');
        post(message, transfer);
      };
      workers.push(lb);
      return lb;
    },
    ...options,
  });
  const started = client.start();
  await workers[0].settle();
  expect(await started).toBe(true);
  return { client, workers };
}

/** Resolves with the outcome if there is one after the worker has said everything it will say, else with `pending`. */
async function outcomeOrPending<T>(lb: Loopback, done: Promise<T>): Promise<T | 'pending'> {
  await lb.settle();
  return Promise.race([
    done,
    new Promise<'pending'>((resolve) => {
      setTimeout(() => {
        resolve('pending');
      }, 20);
    }),
  ]);
}

describe('controls: what the client does today with operations it cannot send', () => {
  it('ends an operation with a finite but extreme gain: the worker answers it by operation', async () => {
    const { client, workers } = await ready();
    const huge = client.execute({ kind: 'gain-rgb', gain: 1e308 }, tile());
    expect(await outcomeOrPending(workers[0], huge.done)).toMatchObject({ status: 'error', code: 'non-finite-output' });
    expect(client.stats().pending).toBe(0);
  });

  it('ends a stuck operation as `restarted` when the owner restarts, and works again', async () => {
    const { client, workers } = await ready();
    const stuck = client.execute(unreadable, tile());
    await workers[0].settle();
    expect(client.stats().pending).toBe(1);
    const restarted = client.restart();
    await workers[1].settle();
    expect(await restarted).toBe(true);
    expect(await stuck.done).toEqual({ status: 'restarted' });
    const run = client.execute(invert, tile());
    await workers[1].settle();
    expect((await run.done).status).toBe('done');
  });
});

describe('an operation the worker cannot read', () => {
  it.fails('does not stay pending', async () => {
    const { client, workers } = await ready();
    const outcome = await Promise.resolve()
      .then(() => outcomeOrPending(workers[0], client.execute(unreadable, tile()).done))
      .catch(() => 'refused by throwing');
    expect(outcome).not.toBe('pending');
  });

  it.fails('does not lock out later requests once as many as the bound have been sent', async () => {
    const { client, workers } = await ready({ maxPending: 4 });
    for (let i = 0; i < 4; i++) {
      try {
        client.execute(unreadable, tile());
      } catch {
        // refusing by throwing is one way to fix the defect
      }
    }
    await workers[0].settle();
    const later = client.execute(invert, tile());
    await workers[0].settle();
    expect((await later.done).status).toBe('done');
  });
});

describe('a post that throws, under the bound', () => {
  it.fails('does not fill the pending bound', async () => {
    let failing = true;
    const { client, workers } = await ready({ maxPending: 3 }, () => failing);
    for (let i = 0; i < 3; i++) {
      try {
        client.execute(invert, tile());
      } catch {
        // the post threw
      }
    }
    failing = false;
    const later = client.execute(invert, tile());
    await workers[0].settle();
    expect((await later.done).status).toBe('done');
  });
});
