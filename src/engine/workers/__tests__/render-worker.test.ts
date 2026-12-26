import { describe, expect, it } from 'vitest';

import { applyTileOperationOracle } from '../../backends/cpu/tile-ops';
import { type TilePayload, type WorkerResponse, WORKER_PROTOCOL_VERSION } from '../../contracts/worker-protocol';
import { createRenderWorkerCore } from '../render-worker-core';
import { RenderClient, type WorkerLike } from '../render-client';
import { createLoopback, type Loopback } from './loopback';

function tile(width: number, height: number, seed = 1): TilePayload {
  const pixels = new Float32Array(width * height * 4);
  let s = seed;
  for (let i = 0; i < pixels.length; i++) {
    s = (s * 1103515245 + 12345) % 2147483648;
    pixels[i] = (s / 2147483648) * 2 - 0.5; // includes negatives and values above 1
  }
  return { width, height, pixels };
}

async function readyClient(lb: Loopback, id = { sessionId: 's1', documentId: 'd1' }) {
  const client = new RenderClient({ ...id, createWorker: () => lb });
  const started = client.start();
  await lb.settle();
  expect(await started).toBe(true);
  return client;
}

describe('render worker over a cloning loopback', () => {
  it('computes the CPU oracle result and leaves the caller buffer attached', async () => {
    const lb = createLoopback({ bandRows: 3 });
    const client = await readyClient(lb);
    const input = tile(7, 10);
    const before = new Float32Array(input.pixels);
    const progress: number[] = [];
    const { done } = client.execute({ kind: 'gain-rgb', gain: 1.5 }, input, (rows) => progress.push(rows));
    await lb.settle();
    const outcome = await done;
    expect(outcome.status).toBe('done');
    if (outcome.status !== 'done') return;
    expect(Array.from(outcome.output.pixels)).toEqual(
      Array.from(applyTileOperationOracle({ kind: 'gain-rgb', gain: 1.5 }, input).pixels)
    );
    // The client transferred a copy: the caller's array is intact and still attached.
    expect(input.pixels.length).toBe(7 * 10 * 4);
    expect(Array.from(input.pixels)).toEqual(Array.from(before));
    expect(progress).toEqual([3, 6, 9, 10]);
    expect(client.stats()).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
  });

  it('cancel stops a running operation between bands and publishes nothing', async () => {
    let release!: () => void;
    const gate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const lb = createLoopback({ bandRows: 1, yieldToEvents: gate });
    const client = await readyClient(lb);
    const { operationId, done } = client.execute({ kind: 'invert-rgb' }, tile(2, 5));
    await lb.deliverToWorker(); // accepted + first band running, now parked at the gate
    lb.deliverToClient();
    client.cancel(operationId);
    await lb.deliverToWorker(); // cancel marks the running operation
    release();
    await lb.settle();
    expect(await done).toEqual({ status: 'cancelled' });
    const posted = lb.toClient.length;
    expect(posted).toBe(0);
  });

  it('a result that races a cancel is still reported as cancelled', async () => {
    const lb = createLoopback();
    const client = await readyClient(lb);
    const { operationId, done } = client.execute({ kind: 'invert-rgb' }, tile(2, 2));
    await lb.deliverToWorker();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    // The worker has already posted accepted and its result; the cancel arrives too late.
    expect((lb.toClient as WorkerResponse[]).map((m) => m.type)).toContain('result');
    client.cancel(operationId);
    await lb.settle();
    expect(await done).toEqual({ status: 'cancelled' });
  });

  it('queued operations beyond the bound are refused with queue-full', async () => {
    const lb = createLoopback({ maxQueued: 2 });
    const client = await readyClient(lb);
    const runs = [0, 1, 2].map(() => client.execute({ kind: 'invert-rgb' }, tile(1, 1)).done);
    await lb.settle();
    const outcomes = await Promise.all(runs);
    expect(outcomes.map((o) => o.status)).toEqual(['done', 'done', 'error']);
    expect(outcomes[2]).toMatchObject({ code: 'queue-full' });
  });

  it('a restart ends pending operations as restarted and ignores the old worker', async () => {
    const workers: Loopback[] = [];
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => {
        const lb = createLoopback();
        workers.push(lb);
        return lb;
      },
    });
    const first = client.start();
    await workers[0].settle();
    await first;
    const { done } = client.execute({ kind: 'invert-rgb' }, tile(3, 3));
    await workers[0].deliverToWorker();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    const oldReplies = [...workers[0].toClient];
    const handler = workers[0].onmessage;
    const second = client.restart();
    expect(await done).toEqual({ status: 'restarted' });
    expect(workers[0].terminated).toBe(true);
    await workers[1].settle();
    expect(await second).toBe(true);
    expect(client.getGeneration()).toBe(2);
    // Even if the old worker's replies still reached the client, they belong to generation 1.
    expect(handler).not.toBeNull();
    for (const data of oldReplies) handler?.({ data });
    expect(client.stats().staleIdentity).toBe(oldReplies.length);
    expect(client.stats().pending).toBe(0);
  });

  it('a worker failure ends pending work as failed and further executes refuse', async () => {
    const lb = createLoopback();
    const client = await readyClient(lb);
    const { done } = client.execute({ kind: 'invert-rgb' }, tile(1, 1));
    lb.onerror?.(new Event('error'));
    expect(await done).toMatchObject({ status: 'failed' });
    expect(client.getState()).toBe('failed');
    const again = await client.execute({ kind: 'invert-rgb' }, tile(1, 1)).done;
    expect(again).toMatchObject({ status: 'failed' });
  });

  it('a worker that cannot be constructed leaves the client failed, not ready', async () => {
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => {
        throw new Error('no workers here');
      },
    });
    expect(await client.start()).toBe(false);
    expect(client.getState()).toBe('failed');
  });

  it('a worker that never answers initialize times out as failed', async () => {
    const silent: WorkerLike = { postMessage() {}, onmessage: null, onerror: null, terminate() {} };
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => silent,
      startTimeoutMs: 5,
    });
    expect(await client.start()).toBe(false);
    expect(client.getState()).toBe('failed');
  });

  it('non-finite output is refused by the worker', async () => {
    const lb = createLoopback();
    const client = await readyClient(lb);
    const input = tile(2, 2);
    input.pixels[5] = 3e38;
    const { done } = client.execute({ kind: 'gain-rgb', gain: 10 }, input);
    await lb.settle();
    expect(await done).toMatchObject({ status: 'error', code: 'non-finite-output' });
  });

  it('probes capabilities inside the worker scope', async () => {
    const lb = createLoopback({
      probeEnvironment: () => ({
        environment: 'worker',
        gpu: undefined,
        hardwareConcurrency: 4,
        offscreenCanvas: false,
      }),
    });
    const client = await readyClient(lb);
    const report = client.probeCapabilities();
    await lb.settle();
    expect(await report).toEqual({
      version: 1,
      environment: 'worker',
      hardwareConcurrency: 4,
      offscreenCanvas: false,
      webgpu: { status: 'absent' },
    });
  });
});

/** A worker double the test scripts reply by reply, to check what the client accepts. */
function scripted() {
  const sent: unknown[] = [];
  const worker: WorkerLike = {
    postMessage: (m) => sent.push(m),
    onmessage: null,
    onerror: null,
    terminate() {},
  };
  return { worker, sent, reply: (data: unknown) => worker.onmessage?.({ data }) };
}

const ID = { sessionId: 's1', documentId: 'd1', generation: 1 };

async function scriptedReady() {
  const s = scripted();
  const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => s.worker });
  const started = client.start();
  s.reply({ ...ID, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION });
  expect(await started).toBe(true);
  return { ...s, client };
}

function output(width: number, height: number, value = 0.25) {
  return { width, height, pixels: new Float32Array(width * height * 4).fill(value) };
}

describe('render client identity and ordering', () => {
  it('drops replies for another session, document or generation', async () => {
    const { client, reply } = await scriptedReady();
    const { operationId, done } = client.execute({ kind: 'invert-rgb' }, tile(1, 1));
    reply({ ...ID, type: 'accepted', operationId });
    for (const wrong of [{ sessionId: 's2' }, { documentId: 'd2' }, { generation: 2 }]) {
      reply({ ...ID, ...wrong, type: 'result', operationId, algorithmVersion: 1, output: output(1, 1) });
    }
    expect(client.stats().staleIdentity).toBe(3);
    expect(client.stats().pending).toBe(1);
    reply({ ...ID, type: 'result', operationId, algorithmVersion: 1, output: output(1, 1) });
    expect((await done).status).toBe('done');
  });

  it('drops a result before accepted, a second accepted, and a duplicate result', async () => {
    const { client, reply } = await scriptedReady();
    const { operationId, done } = client.execute({ kind: 'invert-rgb' }, tile(1, 1));
    const result = { ...ID, type: 'result', operationId, algorithmVersion: 1, output: output(1, 1) };
    reply(result);
    expect(client.stats().outOfOrder).toBe(1);
    reply({ ...ID, type: 'accepted', operationId });
    reply({ ...ID, type: 'accepted', operationId });
    expect(client.stats().outOfOrder).toBe(2);
    reply({ ...result, output: output(1, 1) });
    expect((await done).status).toBe('done');
    reply({ ...result, output: output(1, 1) });
    expect(client.stats().unknownOperation).toBe(1);
  });

  it('drops progress that goes backwards or names another tile height', async () => {
    const { client, reply } = await scriptedReady();
    const seen: number[] = [];
    const { operationId } = client.execute({ kind: 'invert-rgb' }, tile(1, 4), (rows) => seen.push(rows));
    reply({ ...ID, type: 'accepted', operationId });
    reply({ ...ID, type: 'progress', operationId, completedRows: 2, totalRows: 4 });
    reply({ ...ID, type: 'progress', operationId, completedRows: 1, totalRows: 4 });
    reply({ ...ID, type: 'progress', operationId, completedRows: 3, totalRows: 5 });
    expect(seen).toEqual([2]);
    expect(client.stats().outOfOrder).toBe(2);
  });

  it('refuses a result whose size, version or samples do not match', async () => {
    const { client, reply } = await scriptedReady();
    const cases = [
      { algorithmVersion: 2, output: output(1, 1) },
      { algorithmVersion: 1, output: output(2, 1) },
      { algorithmVersion: 1, output: output(1, 1, Number.NaN) },
    ];
    for (const c of cases) {
      const { operationId, done } = client.execute({ kind: 'invert-rgb' }, tile(1, 1));
      reply({ ...ID, type: 'accepted', operationId });
      reply({ ...ID, type: 'result', operationId, ...c });
      expect(await done).toMatchObject({ status: 'error', code: 'bad-result' });
    }
  });

  it('counts malformed replies as invalid', async () => {
    const { client, reply } = await scriptedReady();
    reply(null);
    reply({ ...ID, type: 'nonsense' });
    reply({
      ...ID,
      type: 'result',
      operationId: 'x',
      algorithmVersion: 1,
      output: { width: 1, height: 1, pixels: [] },
    });
    expect(client.stats().invalid).toBe(3);
  });

  it('a ready that names another protocol version fails the start at once', async () => {
    const s = scripted();
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => s.worker,
      startTimeoutMs: 600_000,
    });
    const started = client.start();
    s.reply({ ...ID, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION + 1 });
    expect(await started).toBe(false);
    expect(client.getState()).toBe('failed');
  });

  it('a protocol-mismatch error during start fails the start', async () => {
    const s = scripted();
    const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => s.worker });
    const started = client.start();
    s.reply({ ...ID, type: 'error', operationId: null, code: 'protocol-mismatch', message: 'v2' });
    expect(await started).toBe(false);
    expect(client.getState()).toBe('failed');
  });
});

describe('render worker core rules', () => {
  function core(options = {}) {
    const posted: WorkerResponse[] = [];
    const c = createRenderWorkerCore((m) => posted.push(m), options);
    return { posted, handle: c.handle };
  }
  const init = { ...ID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION };
  const exec = (operationId: string, extra = {}) => ({
    ...ID,
    type: 'execute',
    operationId,
    algorithmVersion: 1,
    operation: { kind: 'invert-rgb' },
    input: tile(1, 1),
    ...extra,
  });

  it('bounds accepted IDs without evicting completed, cancelled or released operations', async () => {
    const { posted, handle } = core({ maxAcceptedOperations: 3 });
    await handle(init);
    await handle(exec('completed'));
    for (let i = 0; i < 50 && !posted.some((m) => m.type === 'result' && m.operationId === 'completed'); i++) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1);
      });
    }
    expect(posted.some((m) => m.type === 'result' && m.operationId === 'completed')).toBe(true);
    await handle(exec('cancelled'));
    await handle({ ...ID, type: 'cancel', operationId: 'cancelled' });
    await handle(exec('released'));
    await handle({ ...ID, type: 'release', operationId: 'released' });
    const cancelled = () => posted.some((m) => m.type === 'cancelled' && m.operationId === 'cancelled');
    for (let i = 0; i < 50 && !cancelled(); i++) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1);
      });
    }
    expect(cancelled()).toBe(true);
    await handle(exec('overflow'));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'operation-limit', operationId: 'overflow' });
    for (const id of ['completed', 'cancelled', 'released']) {
      await handle(exec(id));
      expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'duplicate-operation', operationId: id });
    }
  });

  it('does not retain refused IDs and rejects oversized IDs', async () => {
    const { posted, handle } = core({ maxAcceptedOperations: 1 });
    await handle(init);
    await handle(exec('retry', { algorithmVersion: 9 }));
    expect(posted.at(-1)).toMatchObject({ code: 'algorithm-mismatch' });
    // 256 characters is still an ordinary ID.
    const { posted: longest, handle: other } = core({ maxAcceptedOperations: 1 });
    await other(init);
    await other(exec('y'.repeat(256)));
    expect(longest.some((m) => m.type === 'accepted')).toBe(true);
    await handle(exec('x'.repeat(257)));
    // Refused before it is hashed or echoed back.
    expect(posted.at(-1)).toMatchObject({ code: 'invalid-request', operationId: null });
    expect(JSON.stringify(posted.at(-1))).not.toContain('xxxx');
    await handle(exec('retry'));
    expect(posted.some((m) => m.type === 'accepted' && m.operationId === 'retry')).toBe(true);
  });

  it('caps what a refusal sends back, whichever refusal it is (PEWORK-1170)', async () => {
    const huge = 'x'.repeat(100_000);
    const { posted, handle } = core();
    await handle(exec('a'));
    await handle(exec(huge));
    expect(posted.at(-1)).toMatchObject({ code: 'not-initialized', operationId: null });
    await handle(init);
    await handle(exec(huge, { sessionId: 'other' }));
    expect(posted.at(-1)).toMatchObject({ code: 'wrong-identity', operationId: null });
    await handle({ ...ID, type: huge });
    expect(posted.at(-1)).toMatchObject({ code: 'invalid-request' });
    for (const message of posted) expect(JSON.stringify(message).length).toBeLessThan(1_000);
  });

  it('retains 65,536 accepted IDs by default and then refuses (PEWORK-1170)', async () => {
    const { posted, handle } = core();
    await handle(init);
    for (let n = 1; n <= 65_536; n++) {
      await handle(exec(`op-${n}`));
      await handle({ ...ID, type: 'cancel', operationId: `op-${n}` });
    }
    expect(posted.some((m) => m.type === 'error')).toBe(false);
    await handle(exec('one-over'));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'operation-limit' });
  });

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])('rejects a generation limit of %s', (maxAcceptedOperations) => {
    expect(() => core({ maxAcceptedOperations })).toThrow('maxAcceptedOperations');
  });

  it.each(['sessionId', 'documentId'])('never repeats an oversized %s (PEWORK-1170)', async (field) => {
    const huge = { [field]: 'x'.repeat(100_000) };
    const { posted, handle } = core();
    await handle(exec('before', huge));
    await handle({ ...init, ...huge });
    // Without an identity of its own the worker has nothing to answer as.
    expect(posted).toEqual([]);
    await handle(init);
    await handle(exec('after', huge));
    await handle({ ...ID, type: 'probe-capabilities', requestId: 'x'.repeat(100_000) });
    expect(posted.slice(1)).toEqual([
      expect.objectContaining({ code: 'invalid-request' }),
      expect.objectContaining({ code: 'invalid-request' }),
    ]);
    for (const message of posted) expect(JSON.stringify(message).length).toBeLessThan(1_000);
  });

  it('refuses a protocol 5 client at initialize, with a code that client can read (PEWORK-1170)', async () => {
    const { posted, handle } = core();
    await handle({ ...init, protocolVersion: 5 });
    expect(posted).toEqual([expect.objectContaining({ type: 'error', code: 'protocol-mismatch', operationId: null })]);
  });

  it('does not count a queue-full refusal against the generation limit (PEWORK-1170)', async () => {
    const { posted, handle } = core({ maxQueued: 1, maxAcceptedOperations: 2 });
    await handle(init);
    await handle(exec('first'));
    await handle(exec('second'));
    expect(posted.at(-1)).toMatchObject({ code: 'queue-full', operationId: 'second' });
    for (let i = 0; i < 50 && !posted.some((m) => m.type === 'result'); i++) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1);
      });
    }
    await handle(exec('second'));
    expect(posted.some((m) => m.type === 'accepted' && m.operationId === 'second')).toBe(true);
  });

  it('refuses work before initialize and a second identity after it', async () => {
    const { posted, handle } = core();
    await handle(exec('a'));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'not-initialized' });
    await handle(init);
    await handle({ ...init, generation: 2 });
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'wrong-identity' });
    await handle(exec('b', { documentId: 'other' }));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'wrong-identity', operationId: 'b' });
  });

  it('refuses a reused operation ID and a wrong algorithm version', async () => {
    const { posted, handle } = core();
    await handle(init);
    await handle(exec('a'));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
    await handle(exec('a'));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'duplicate-operation' });
    await handle(exec('c', { algorithmVersion: 9 }));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'algorithm-mismatch' });
  });

  it('refuses a protocol version it does not speak', async () => {
    const { posted, handle } = core();
    await handle({ ...init, protocolVersion: 99 });
    expect(posted).toEqual([expect.objectContaining({ type: 'error', code: 'protocol-mismatch' })]);
  });

  it('answers nothing after dispose, and drops queued work', async () => {
    const { posted, handle } = core();
    await handle(init);
    await handle(exec('a'));
    await handle({ ...ID, type: 'dispose' });
    const count = posted.length;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
    await handle(exec('b'));
    expect(posted.length).toBe(count);
    expect(posted.map((m) => m.type)).not.toContain('result');
  });
});
