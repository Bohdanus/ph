/**
 * PEWORK-1413: the DEFAULT bounds of the render client. The bounds test sets small limits, so a wrong default
 * (64 pending operations, 1 GiB of queued tile content) would pass it. These tests build the client with no
 * limits at all.
 *
 * The byte default is shown without allocating a gigabyte: a small payload reports a `byteLength` over the budget,
 * which is all the refusal reads before it copies. Lives under src/, so no meta-test registration is needed.
 */
import { describe, expect, it } from 'vitest';

import { DEFAULT_MAX_PENDING_OPERATIONS, DEFAULT_MAX_QUEUED_BYTES, RenderClient } from '../render-client';
import { createLoopback, type Loopback } from './loopback';

const invert = { kind: 'invert-rgb' } as const;
const tile = () => ({ width: 1, height: 1, pixels: new Float32Array([0.25, 0.5, 0.75, 1]) });

async function ready() {
  const workers: Loopback[] = [];
  const client = new RenderClient({
    sessionId: 's1',
    documentId: 'd1',
    createWorker: () => {
      workers.push(createLoopback({ maxQueued: 1000 }));
      return workers[workers.length - 1];
    },
  });
  const started = client.start();
  await workers[0].settle();
  expect(await started).toBe(true);
  return { client, lb: workers[0] };
}

describe('the default bounds', () => {
  it('are 64 pending operations and 1 GiB of tile content', () => {
    expect(DEFAULT_MAX_PENDING_OPERATIONS).toBe(64);
    expect(DEFAULT_MAX_QUEUED_BYTES).toBe(1024 * 1024 * 1024);
  });

  it('let 64 operations be pending and refuse the 65th before posting it', async () => {
    const { client, lb } = await ready();
    const runs = Array.from({ length: 64 }, () => client.execute(invert, tile()));
    expect(client.stats().pending).toBe(64);
    expect(lb.toWorker).toHaveLength(64);

    const over = client.execute(invert, tile());
    expect(await over.done).toMatchObject({ status: 'error', code: 'queue-full' });
    expect(lb.toWorker).toHaveLength(64);
    expect(client.stats().pending).toBe(64);

    await lb.settle();
    expect((await Promise.all(runs.map((run) => run.done))).every((outcome) => outcome.status === 'done')).toBe(true);
    const later = client.execute(invert, tile());
    await lb.settle();
    expect((await later.done).status).toBe('done');
  });

  it('refuse a request of more than 1 GiB as over-budget, and post nothing', async () => {
    const { client, lb } = await ready();
    const pixels = new Float32Array([0.25, 0.5, 0.75, 1]);
    Object.defineProperty(pixels, 'byteLength', { value: DEFAULT_MAX_QUEUED_BYTES + 16 });
    const run = client.execute(invert, { width: 1, height: 1, pixels });
    expect(lb.toWorker).toEqual([]);
    expect(await run.done).toMatchObject({ status: 'error', code: 'over-budget' });
    expect(client.stats().pending).toBe(0);
  });
});
