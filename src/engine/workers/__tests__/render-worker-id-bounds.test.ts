// Pins what the existing worker tests leave open about the
// identifier bound and the generation limit: the exact 256 / 257 boundary at every place an identifier
// enters or leaves the worker, the unit of the bound (UTF-16 code units), the exact size of an echoed
// message, and that refused composites do not use up accepted-ID capacity.
import { describe, expect, it } from 'vitest';

import {
  MAX_ID_LENGTH,
  type WorkerResponse,
  WORKER_PROTOCOL_VERSION,
  WorkerProtocolError,
  parseWorkerRequest,
  parseWorkerResponse,
} from '../../contracts/worker-protocol';
import { RenderClient } from '../render-client';
import { createRenderWorkerCore, type RenderWorkerCoreOptions } from '../render-worker-core';
import { createLoopback, type Loopback } from './loopback';

const ID = { sessionId: 's1', documentId: 'd1', generation: 1 };
const init = { ...ID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION };
const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

function core(options: RenderWorkerCoreOptions = {}) {
  const posted: WorkerResponse[] = [];
  const worker = createRenderWorkerCore((m) => posted.push(m), options);
  return { posted, handle: worker.handle };
}
const exec = (operationId: string, extra: Record<string, unknown> = {}) => ({
  ...ID,
  type: 'execute',
  operationId,
  algorithmVersion: 1,
  operation: { kind: 'invert-rgb' },
  input: { width: 1, height: 1, pixels: new Float32Array(4) },
  ...extra,
});
const accepted = (posted: WorkerResponse[], operationId: string) =>
  posted.some((m) => m.type === 'accepted' && m.operationId === operationId);

describe('the identifier bound at the protocol boundary', () => {
  const canvas = { [Symbol.toStringTag]: 'OffscreenCanvas', width: 1, height: 1 };
  const at = (n: number) => 'i'.repeat(n);

  it('is 256', () => {
    expect(MAX_ID_LENGTH).toBe(256);
  });

  it.each([
    ['sessionId', (v: string) => ({ ...ID, sessionId: v, type: 'dispose' })],
    ['documentId', (v: string) => ({ ...ID, documentId: v, type: 'dispose' })],
    ['a probe requestId', (v: string) => ({ ...ID, type: 'probe-capabilities', requestId: v })],
    ['an attach requestId', (v: string) => ({ ...ID, type: 'attach-canvas', requestId: v, canvas })],
  ])('a request takes %s of 256 characters and refuses 257', (_name, build) => {
    expect(() => parseWorkerRequest(build(at(256)))).not.toThrow();
    expect(() => parseWorkerRequest(build(at(257)))).toThrow(WorkerProtocolError);
    expect(() => parseWorkerRequest(build(at(100_000)))).toThrow(/exceeds 256 characters/);
  });

  it.each([
    ['sessionId', (v: string) => ({ ...ID, sessionId: v, type: 'disposed' })],
    ['documentId', (v: string) => ({ ...ID, documentId: v, type: 'disposed' })],
    ['a capabilities requestId', (v: string) => ({ ...ID, type: 'capabilities', requestId: v, report: {} })],
    ['a canvas-attached requestId', (v: string) => ({ ...ID, type: 'canvas-attached', requestId: v })],
  ])('a response takes %s of 256 characters and refuses 257', (_name, build) => {
    expect(() => parseWorkerResponse(build(at(256)))).not.toThrow();
    expect(() => parseWorkerResponse(build(at(257)))).toThrow(WorkerProtocolError);
  });
});

describe('the unit of the identifier bound is the UTF-16 code unit', () => {
  // `String.length` counts code units: an emoji is two, so 128 of them are 256 "characters" to the
  // bound while being 512 bytes of UTF-8; a CJK character is one unit and three bytes.
  it.each([
    ['128 emoji (256 code units, 512 UTF-8 bytes)', '😀'.repeat(128), true],
    ['129 emoji (258 code units)', '😀'.repeat(129), false],
    ['256 CJK characters (256 code units, 768 UTF-8 bytes)', '漢'.repeat(256), true],
    ['257 CJK characters', '漢'.repeat(257), false],
  ])('an operation ID of %s', async (_name, operationId, taken) => {
    const { posted, handle } = core();
    await handle(init);
    await handle(exec(operationId));
    if (taken) {
      expect(accepted(posted, operationId)).toBe(true);
    } else {
      expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'invalid-request', operationId: null });
      expect(posted.some((m) => m.type === 'accepted')).toBe(false);
    }
  });
});

describe('what a refusal echoes', () => {
  it('sends a 256-character operation ID back and not a 257-character one', async () => {
    const { posted, handle } = core({ maxAcceptedOperations: 1 });
    const longest = 'o'.repeat(256);
    await handle(exec(longest)); // not initialized yet
    expect(posted.at(-1)).toMatchObject({ code: 'not-initialized', operationId: longest });
    await handle(init);
    await handle(exec(longest));
    expect(accepted(posted, longest)).toBe(true);
    await handle(exec(longest)); // a duplicate keeps its identity
    expect(posted.at(-1)).toMatchObject({ code: 'duplicate-operation', operationId: longest });
    await handle(exec('p'.repeat(256))); // the generation limit keeps the identity too
    expect(posted.at(-1)).toMatchObject({ code: 'operation-limit', operationId: 'p'.repeat(256) });
    await handle(exec('q'.repeat(257), { sessionId: 'other' }));
    expect(posted.at(-1)).toMatchObject({ code: 'wrong-identity', operationId: null });
  });

  it('cuts a message at exactly 512 characters', async () => {
    const { posted, handle } = core();
    await handle(init);
    await handle({ ...ID, type: 'x'.repeat(2000) });
    const reply = posted.at(-1) as Extract<WorkerResponse, { type: 'error' }>;
    expect(reply.code).toBe('invalid-request');
    expect(reply.message).toHaveLength(512);
  });

  it('says nothing, and keeps nothing, for a cancel or a release with an oversized ID', async () => {
    const { posted, handle } = core({ maxAcceptedOperations: 1 });
    await handle(init);
    const before = posted.length;
    await handle({ ...ID, type: 'cancel', operationId: 'x'.repeat(100_000) });
    await handle({ ...ID, type: 'release', operationId: 'x'.repeat(100_000) });
    expect(posted).toHaveLength(before);
    await handle(exec('after'));
    expect(accepted(posted, 'after')).toBe(true);
  });
});

describe('a refused composite does not use up accepted-ID capacity', () => {
  const grid = { width: 3, height: 2, tileSize: 3 };
  const zeros = () => new Float32Array(3 * 2 * 4);
  const composite = (operationId: string, revision: number, tiles: Record<string, unknown>[] | null = null) => ({
    ...ID,
    type: 'composite',
    operationId,
    revision,
    grid,
    output: { pixels: true, present: false },
    spec: { mode: 'translate', dx: 0, dy: 0, tiles: tiles ?? [{ tx: 0, ty: 0, content: zeros() }] },
  });
  const fakeDevice = () => {
    let lost!: (info: GPUDeviceLostInfo) => void;
    return {
      lost: new Promise<GPUDeviceLostInfo>((resolve) => {
        lost = resolve;
      }),
      destroy: () => lost({ reason: 'destroyed', message: '' } as GPUDeviceLostInfo),
    } as unknown as GPUDevice;
  };
  /** A GPU whose runs wait until `open()` is called. */
  const gate = () => {
    let release!: () => void;
    let held = false;
    return {
      hold: () => {
        held = true;
      },
      open: () => release?.(),
      options: {
        lossGraceMs: 1,
        provider: async () => fakeDevice(),
        runner: async () => {
          if (held) {
            held = false;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return { status: 'done' as const, pixels: zeros(), banksUsed: 1, tilesUploaded: 1 };
        },
      },
    };
  };

  it('for a revision that is out of order', async () => {
    const { posted, handle } = core({ maxAcceptedOperations: 2, composite: gate().options });
    await handle(init);
    await handle(composite('a', 5));
    await handle(composite('b', 5));
    expect(posted.at(-1)).toMatchObject({ code: 'revision-order', operationId: 'b' });
    await handle(composite('b', 6));
    expect(accepted(posted, 'b')).toBe(true);
    await handle(composite('c', 7));
    expect(posted.at(-1)).toMatchObject({ code: 'operation-limit', operationId: 'c' });
    await flush();
  });

  it('for a tile the worker does not know yet', async () => {
    const { posted, handle } = core({ maxAcceptedOperations: 1, composite: gate().options });
    await handle(init);
    await handle(composite('a', 1, [{ tx: 0, ty: 0, tileId: 'unseen', tileVersion: 1 }]));
    expect(posted.at(-1)).toMatchObject({ type: 'refused', reason: 'unknown-tile', operationId: 'a' });
    await handle(composite('a', 1, [{ tx: 0, ty: 0, tileId: 'unseen', tileVersion: 1, content: zeros() }]));
    expect(accepted(posted, 'a')).toBe(true);
    await flush();
  });

  it('for a full queue', async () => {
    const g = gate();
    const { posted, handle } = core({ maxAcceptedOperations: 2, maxQueued: 1, composite: g.options });
    await handle(init);
    g.hold();
    await handle(composite('a', 1));
    await flush();
    await handle(composite('b', 2));
    expect(posted.at(-1)).toMatchObject({ code: 'queue-full', operationId: 'b' });
    g.open();
    await flush();
    await handle(composite('b', 2));
    expect(accepted(posted, 'b')).toBe(true);
    await flush();
  });

  it('for a present that has no canvas to go to', async () => {
    const { posted, handle } = core({ maxAcceptedOperations: 1, composite: gate().options });
    await handle(init);
    await handle({ ...composite('a', 1), output: { pixels: false, present: true } });
    expect(posted.at(-1)).toMatchObject({ code: 'invalid-request', operationId: 'a' });
    await handle(composite('a', 1));
    expect(accepted(posted, 'a')).toBe(true);
    await flush();
  });
});

describe('a late reply of an old generation cannot settle a request of the new one', () => {
  it("whichever channel it arrives on, and even if it carries the new request's operation ID", async () => {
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
    expect(await first).toBe(true);
    const oldHandler = workers[0].onmessage!; // what a late delivery of the first worker would go through
    const second = client.restart();
    await workers[1].settle();
    expect(await second).toBe(true);
    expect(client.getGeneration()).toBe(2);

    const run = client.execute({ kind: 'invert-rgb' }, { width: 1, height: 1, pixels: new Float32Array([0, 0, 0, 1]) });
    const reply = (generation: number, type: string, extra: Record<string, unknown> = {}) => ({
      data: { sessionId: 's1', documentId: 'd1', generation, type, operationId: run.operationId, ...extra },
    });
    const forgedResult = {
      algorithmVersion: 1,
      output: { width: 1, height: 1, pixels: new Float32Array([1, 1, 1, 1]) },
    };
    // The old channel, claiming the new generation.
    oldHandler(reply(2, 'accepted'));
    oldHandler(reply(2, 'result', forgedResult));
    // The new channel, claiming the old generation.
    workers[1].onmessage!(reply(1, 'accepted'));
    workers[1].onmessage!(reply(1, 'result', forgedResult));
    // The old channel, speaking as the old generation.
    oldHandler(reply(1, 'result', forgedResult));
    expect(client.stats()).toMatchObject({ staleIdentity: 5, pending: 1 });
    expect(await Promise.race([run.done, flush().then(() => 'still pending')])).toBe('still pending');

    await workers[1].settle();
    expect(await run.done).toMatchObject({ status: 'done' });
  });
});
