/**
 * PEWORK-1483 (the PEWORK-1413 residual): an `execute` request that cannot be sent must leave nothing pending. The
 * worker's answer to an operation it cannot read names no operation, a ready client ignores it and has no timer of its
 * own, so such an entry held its slot and bytes until `restart()`; a post that throws left the same entry behind. With
 * `maxPending` of them every later request was `queue-full`. Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type TileOperation, WorkerProtocolError } from '../../contracts/worker-protocol';
import { type RenderClientOptions, RenderClient } from '../render-client';
import { createLoopback, type Loopback } from './loopback';

const invert = { kind: 'invert-rgb' } as const;
const tile = () => ({ width: 1, height: 1, pixels: new Float32Array([0.25, 0.5, 0.75, 1]) });
const unreadable = { kind: 'gain-rgb', gain: Number.NaN } as const;
const boom = new Error('DataCloneError');

async function ready(options: Partial<RenderClientOptions> = {}, failPosts?: () => boolean) {
  const workers: Loopback[] = [];
  const client = new RenderClient({
    sessionId: 's1',
    documentId: 'd1',
    createWorker: () => {
      const lb = createLoopback();
      const post = lb.postMessage.bind(lb);
      lb.postMessage = (message, transfer) => {
        if (failPosts?.() && message.type === 'execute') throw boom;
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

/** Counts Float32Array copies of another array made while installed. */
function countCopies() {
  const counter = { copies: 0 };
  vi.stubGlobal(
    'Float32Array',
    new Proxy(Float32Array, {
      construct(target, args, newTarget) {
        if (ArrayBuffer.isView(args[0])) counter.copies++;
        return Reflect.construct(target, args, newTarget) as object;
      },
    })
  );
  return counter;
}

const asOperation = (value: unknown) => value as TileOperation;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('operations the protocol accepts', () => {
  it('ends an operation with a finite but extreme gain: the worker answers it by operation', async () => {
    const { client, workers } = await ready();
    const huge = client.execute({ kind: 'gain-rgb', gain: 1e308 }, tile());
    expect(await outcomeOrPending(workers[0], huge.done)).toMatchObject({ status: 'error', code: 'non-finite-output' });
    expect(client.stats().pending).toBe(0);
  });

  it('runs a finite negative gain', async () => {
    const { client, workers } = await ready();
    const run = client.execute({ kind: 'gain-rgb', gain: -0.5 }, tile());
    const outcome = await outcomeOrPending(workers[0], run.done);
    if (outcome === 'pending' || outcome.status !== 'done') throw new Error('did not run');
    expect(Array.from(outcome.output.pixels)).toEqual([-0.125, -0.25, -0.375, 1]);
  });

  it('sends only the known fields, so an extra field that cannot be cloned does no harm', async () => {
    const { client, workers } = await ready();
    const operation = { kind: 'gain-rgb', gain: 2, extra: () => 0 } as const;
    const run = client.execute(operation, tile());
    expect(workers[0].toWorker).toMatchObject([{ type: 'execute' }]);
    expect((workers[0].toWorker[0] as { operation: unknown }).operation).toEqual({ kind: 'gain-rgb', gain: 2 });
    expect((await outcomeOrPending(workers[0], run.done)) as object).toMatchObject({ status: 'done' });
  });
});

describe('a refused or unsent operation leaves the others alone', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an unknown kind', { kind: 'blur' }],
    ['a NaN gain', unreadable],
    ['an infinite gain', { kind: 'gain-rgb', gain: Number.POSITIVE_INFINITY }],
    ['a negative infinite gain', { kind: 'gain-rgb', gain: Number.NEGATIVE_INFINITY }],
    ['a string gain', { kind: 'gain-rgb', gain: '2' }],
    ['a missing gain', { kind: 'gain-rgb' }],
  ])('throws WorkerProtocolError for %s, without copying, posting or recording', async (_name, operation) => {
    const { client, workers } = await ready();
    const held = client.execute(invert, tile());
    const input = tile();
    const counter = countCopies();
    expect(() => client.execute(asOperation(operation), input)).toThrow(WorkerProtocolError);
    expect(counter.copies).toBe(0);
    vi.unstubAllGlobals();
    expect(workers[0].toWorker).toHaveLength(1);
    expect(client.stats().pending).toBe(1);
    expect(input.pixels).toHaveLength(4);
    expect((await outcomeOrPending(workers[0], held.done)) as object).toMatchObject({ status: 'done' });
  });

  it('a post that throws is rethrown and releases only its own slot and bytes', async () => {
    let failing = false;
    // Room for two 16-byte tiles.
    const { client, workers } = await ready({ maxQueuedBytes: 32 }, () => failing);
    const held = client.execute(invert, tile());
    const input = tile();
    failing = true;
    expect(() => client.execute(invert, input)).toThrow(boom);
    failing = false;
    expect(client.stats().pending).toBe(1);
    expect(input.pixels).toHaveLength(4);
    const next = client.execute(invert, tile());
    // The held operation's bytes are still counted: there is no room for a third.
    expect(await client.execute(invert, tile()).done).toMatchObject({ status: 'error', code: 'queue-full' });
    await workers[0].settle();
    expect((await held.done).status).toBe('done');
    expect((await next.done).status).toBe('done');
  });

  it('64 invalid operations strand nothing', async () => {
    const { client, workers } = await ready();
    for (let i = 0; i < 64; i++) expect(() => client.execute(unreadable, tile())).toThrow(WorkerProtocolError);
    expect(client.stats().pending).toBe(0);
    expect(workers[0].toWorker).toHaveLength(0);
    const later = client.execute(invert, tile());
    expect((await outcomeOrPending(workers[0], later.done)) as object).toMatchObject({ status: 'done' });
  });

  it('64 failed posts strand nothing', async () => {
    let failing = true;
    const { client, workers } = await ready({}, () => failing);
    for (let i = 0; i < 64; i++) expect(() => client.execute(invert, tile())).toThrow(boom);
    failing = false;
    expect(client.stats().pending).toBe(0);
    const later = client.execute(invert, tile());
    expect((await outcomeOrPending(workers[0], later.done)) as object).toMatchObject({ status: 'done' });
  });
});

describe('an operation the worker cannot read', () => {
  it('does not stay pending', async () => {
    const { client, workers } = await ready();
    const outcome = await Promise.resolve()
      .then(() => outcomeOrPending(workers[0], client.execute(unreadable, tile()).done))
      .catch(() => 'refused by throwing');
    expect(outcome).not.toBe('pending');
  });

  it('does not lock out later requests once as many as the bound have been sent', async () => {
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
  it('does not fill the pending bound', async () => {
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
