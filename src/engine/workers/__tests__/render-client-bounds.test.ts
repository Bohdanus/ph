/**
 * PEWORK-1413: what the render client refuses before posting, and who renews an exhausted
 * worker. Real client and worker core over the cloning loopback.
 */
import { describe, expect, it } from 'vitest';

import type { RenderWorkerCoreOptions } from '../render-worker-core';
import { type CompositeInput, RenderClient, type RenderClientOptions } from '../render-client';
import { fakeCanvas } from './fake-canvas';
import { createLoopback, type Loopback } from './loopback';

const invert = { kind: 'invert-rgb' } as const;
/** 16 bytes per pixel. */
const tile = (width = 1) => ({ width, height: 1, pixels: new Float32Array(width * 4) });
const content = () => new Float32Array([0.25, 0.5, 0.75, 1]);
const composite = (revision: number, pixels: Float32Array, tileId = 'a', side = 1): CompositeInput => ({
  revision,
  grid: { width: side, height: side, tileSize: 1 },
  spec: { mode: 'translate', dx: 0, dy: 0, tiles: [{ tx: 0, ty: 0, content: pixels, tileId, tileVersion: 1 }] },
});

async function ready(options: Partial<RenderClientOptions> = {}, core: RenderWorkerCoreOptions = {}) {
  const workers: Loopback[] = [];
  const client = new RenderClient({
    sessionId: 's1',
    documentId: 'd1',
    createWorker: () => {
      workers.push(createLoopback(core));
      return workers[workers.length - 1];
    },
    ...options,
  });
  const started = client.start();
  await workers[0].settle();
  expect(await started).toBe(true);
  return { client, workers, lb: workers[0] };
}

/** Holds every execute after its band until `open()`, so it stays pending. */
function gate() {
  const waiting: (() => void)[] = [];
  let opened = false;
  return {
    yieldToEvents: () =>
      new Promise<void>((resolve) => {
        if (opened) resolve();
        else waiting.push(resolve);
      }),
    open() {
      opened = true;
      for (const resolve of waiting.splice(0)) resolve();
    },
  };
}

describe('renewing an exhausted worker', () => {
  it('after operation-limit the client refuses by itself and posts nothing', async () => {
    const { client, lb } = await ready({}, { maxAcceptedOperations: 1 });
    const first = client.execute(invert, tile());
    const over = client.execute(invert, tile());
    await lb.settle();
    expect((await first.done).status).toBe('done');
    expect(await over.done).toMatchObject({ status: 'error', code: 'operation-limit' });
    expect(client.isExhausted()).toBe(true);

    const execute = client.execute(invert, tile());
    const render = client.composite(composite(1, content()));
    expect(lb.toWorker).toEqual([]);
    expect(await execute.done).toMatchObject({ status: 'error', code: 'operation-limit' });
    expect(await render.done).toMatchObject({ status: 'error', code: 'operation-limit' });
    expect(client.tileStats()).toEqual({ uploads: 0, references: 0, resends: 0, trackedIds: 0 });
    expect(client.stats().pending).toBe(0);
  });

  it('renews only once nothing is pending, and once per exhaustion', async () => {
    const held = gate();
    const { client, workers, lb } = await ready({}, { maxAcceptedOperations: 1, yieldToEvents: held.yieldToEvents });
    expect(await client.renew()).toBe(false); // not exhausted
    const first = client.execute(invert, tile());
    const over = client.execute(invert, tile());
    await lb.deliverToWorker();
    lb.deliverToClient();
    expect(await over.done).toMatchObject({ code: 'operation-limit' });

    expect(await client.renew()).toBe(false); // `first` is still running
    expect(workers).toHaveLength(1);
    held.open();
    await lb.settle();
    expect((await first.done).status).toBe('done'); // accepted work drains

    const renewed = client.renew();
    await workers[1].settle();
    expect(await renewed).toBe(true);
    expect(client.getGeneration()).toBe(2);
    expect(client.isExhausted()).toBe(false);
    expect(await client.renew()).toBe(false);
    expect(workers).toHaveLength(2);
    const again = client.execute(invert, tile());
    await workers[1].settle();
    expect((await again.done).status).toBe('done');
  });

  it('does not renew while a canvas is held; the owner restarts explicitly', async () => {
    const { client, workers, lb } = await ready({}, { maxAcceptedOperations: 1 });
    const attached = client.attachCanvas(fakeCanvas().asOffscreen());
    await lb.settle();
    expect(await attached).toBe(true);
    const runs = [client.execute(invert, tile()), client.execute(invert, tile())];
    await lb.settle();
    await Promise.all(runs.map((r) => r.done));
    expect(client.isExhausted()).toBe(true);

    expect(await client.renew()).toBe(false);
    expect(workers).toHaveLength(1);
    const restarted = client.restart();
    expect(client.isExhausted()).toBe(false);
    await workers[1].settle();
    expect(await restarted).toBe(true);
  });
});

describe('sender bounds', () => {
  it('refuses a request whose content alone exceeds the byte budget, before posting it', async () => {
    const { client, lb } = await ready({ maxQueuedBytes: 32 });
    const run = client.execute(invert, tile(3));
    expect(lb.toWorker).toEqual([]);
    expect(await run.done).toMatchObject({ status: 'error', code: 'over-budget' });
    const fits = client.execute(invert, tile(2));
    await lb.settle();
    expect((await fits.done).status).toBe('done');
  });

  it('bounds queued bytes independently of the operation count, and frees them as operations end', async () => {
    const { client, lb } = await ready({ maxQueuedBytes: 32 });
    const two = [client.execute(invert, tile()), client.execute(invert, tile())];
    const third = client.execute(invert, tile());
    expect(lb.toWorker).toHaveLength(2);
    expect(await third.done).toMatchObject({ status: 'error', code: 'queue-full' });
    await lb.settle();
    expect((await Promise.all(two.map((r) => r.done))).map((o) => o.status)).toEqual(['done', 'done']);
    const later = client.execute(invert, tile(2));
    await lb.settle();
    expect((await later.done).status).toBe('done');
  });

  it('bounds the pending map for executes and composites', async () => {
    const { client, lb } = await ready({ maxPending: 2 });
    const two = [client.execute(invert, tile()), client.execute(invert, tile())];
    const execute = client.execute(invert, tile());
    const render = client.composite(composite(1, content()));
    expect(lb.toWorker).toHaveLength(2);
    expect(client.stats().pending).toBe(2);
    expect(await execute.done).toMatchObject({ status: 'error', code: 'queue-full' });
    expect(await render.done).toMatchObject({ status: 'error', code: 'queue-full' });
    await lb.settle();
    await Promise.all(two.map((r) => r.done));
  });

  it('a refused composite records nothing: held tiles stay held and its revision stays unused', async () => {
    const { client, lb } = await ready({ maxQueuedBytes: 16 });
    const a = content();
    const first = client.composite(composite(1, a));
    await lb.settle();
    expect((await first.done).status).toBe('frame');

    const holder = client.execute(invert, tile());
    const posted = lb.toWorker.length;
    // Another grid, so everything would go as content and the sent record would be cleared.
    const refused = client.composite(composite(2, content(), 'b', 2));
    expect(await refused.done).toMatchObject({ status: 'error', code: 'queue-full' });
    expect(lb.toWorker).toHaveLength(posted);
    expect(client.tileStats()).toEqual({ uploads: 1, references: 0, resends: 0, trackedIds: 1 });

    // A reference carries no content, so it fits although the budget is fully used.
    const reference = client.composite(composite(2, a));
    await lb.settle();
    expect((await reference.done).status).toBe('frame');
    expect(client.tileStats()).toMatchObject({ uploads: 1, references: 1 });
    await holder.done;
  });

  /** A client holding tile `a` as sent although the worker's one-tile store has evicted it. */
  async function evicted(options: Partial<RenderClientOptions>, held: ReturnType<typeof gate>) {
    const r = await ready(options, { yieldToEvents: held.yieldToEvents, composite: { tileStoreBytes: 16 } });
    const a = content();
    for (const input of [composite(1, a), composite(2, content(), 'b')]) {
      const run = r.client.composite(input);
      await r.lb.settle();
      expect((await run.done).status).toBe('frame');
    }
    return { ...r, a };
  }

  it('holds an unknown-tile resend to the byte budget', async () => {
    const held = gate();
    const { client, lb, a } = await evicted({ maxQueuedBytes: 16 }, held);
    const holder = client.execute(invert, tile());
    const run = client.composite(composite(3, a));
    await lb.deliverToWorker();
    lb.deliverToClient();
    expect(await run.done).toMatchObject({ status: 'error', code: 'queue-full' });
    expect(lb.toWorker).toEqual([]);
    expect(client.tileStats().resends).toBe(0);
    held.open();
    await lb.settle();
    expect((await holder.done).status).toBe('done');
  });

  it('counts a resend once: it passes a full pending map, then holds its bytes', async () => {
    const held = gate();
    const { client, lb, a } = await evicted({ maxPending: 1, maxQueuedBytes: 16 }, held);
    const run = client.composite(composite(3, a));
    await lb.deliverToWorker();
    lb.deliverToClient(); // unknown-tile: the resend is posted
    expect(lb.toWorker).toHaveLength(1);
    await lb.settle();
    expect((await run.done).status).toBe('frame');
    expect(client.tileStats().resends).toBe(1);
  });

  it('a pending resend holds the bytes of the content it posted', async () => {
    const held = gate();
    const { client, lb, a } = await evicted({ maxQueuedBytes: 16 }, held);
    const run = client.composite(composite(3, a));
    await lb.deliverToWorker();
    lb.deliverToClient();
    const over = client.execute(invert, tile());
    expect(await over.done).toMatchObject({ status: 'error', code: 'queue-full' });
    await lb.settle();
    expect((await run.done).status).toBe('frame');
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a bound of %s', (value) => {
    const ids = { sessionId: 's1', documentId: 'd1' };
    expect(() => new RenderClient({ ...ids, maxPending: value })).toThrow('maxPending');
    expect(() => new RenderClient({ ...ids, maxQueuedBytes: value })).toThrow('maxQueuedBytes');
  });
});
