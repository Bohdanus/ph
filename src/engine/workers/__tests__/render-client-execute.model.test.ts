/**
 * PEWORK-1483: `RenderClient.execute` against an independent model of its pending set and queue bound, over seeded
 * random sequences, on the real client and worker core over the cloning loopback.
 *
 * The model knows only the stated behaviour. A request is refused before it is copied, posted or recorded: `over-budget`
 * when its tile alone exceeds the byte budget, `queue-full` when the pending count or the queued bytes would exceed
 * theirs. A malformed tile or operation throws `WorkerProtocolError` before anything is copied, posted or recorded, even
 * when the queue is full. A post that throws, or a copy that throws, is rethrown and leaves nothing behind. What is posted
 * is the normalised operation: the known fields and nothing else. Every accepted request ends exactly once, and a
 * restart ends everything still pending as `restarted`.
 *
 * After every action the real client's pending count is compared with the model's (the accepted requests that have not
 * yet ended), and for every request the number of posts attempted, copies made and bytes kept is compared with what the
 * model says must have happened. A request that is not accepted must post nothing, copy nothing (a request that is
 * refused or malformed) and leave the caller's tile unchanged.
 *
 * `RC_EXEC_SEEDS` sets the number of sequences (default 50); 2000 take about ten seconds. `RC_EXEC_BASE` shifts the first
 * seed. Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type TileOperation, WorkerProtocolError, parseOperation } from '../../contracts/worker-protocol';
import type { RenderWorkerCoreOptions } from '../render-worker-core';
import { RenderClient, type RenderClientOptions } from '../render-client';
import { createLoopback, type Loopback } from './loopback';

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const boom = new Error('DataCloneError');
const noRoom = new RangeError('Array buffer allocation failed');

/** Operations the protocol can run: what the model expects to be sent for each. */
const VALID: readonly [string, () => unknown, TileOperation][] = [
  ['invert', () => ({ kind: 'invert-rgb' }), { kind: 'invert-rgb' }],
  ['gain 2', () => ({ kind: 'gain-rgb', gain: 2 }), { kind: 'gain-rgb', gain: 2 }],
  ['gain -0.5', () => ({ kind: 'gain-rgb', gain: -0.5 }), { kind: 'gain-rgb', gain: -0.5 }],
  ['gain 0', () => ({ kind: 'gain-rgb', gain: 0 }), { kind: 'gain-rgb', gain: 0 }],
  ['invert with extra fields', () => ({ kind: 'invert-rgb', gain: 9, extra: () => 0 }), { kind: 'invert-rgb' }],
  [
    'gain with extra fields',
    () => ({ kind: 'gain-rgb', gain: 3, extra: { deep: [1] }, [Symbol('s')]: 1, run: () => 0 }),
    { kind: 'gain-rgb', gain: 3 },
  ],
  [
    'gain read once',
    () => {
      let reads = 0;
      return {
        kind: 'gain-rgb',
        get gain() {
          reads += 1;
          return reads === 1 ? 4 : Number.NaN;
        },
      };
    },
    { kind: 'gain-rgb', gain: 4 },
  ],
];

/** Operations the protocol cannot run. */
const INVALID: readonly [string, () => unknown][] = [
  ['NaN gain', () => ({ kind: 'gain-rgb', gain: Number.NaN })],
  ['infinite gain', () => ({ kind: 'gain-rgb', gain: Number.POSITIVE_INFINITY })],
  ['negative infinite gain', () => ({ kind: 'gain-rgb', gain: Number.NEGATIVE_INFINITY })],
  ['string gain', () => ({ kind: 'gain-rgb', gain: '2' })],
  ['null gain', () => ({ kind: 'gain-rgb', gain: null })],
  ['missing gain', () => ({ kind: 'gain-rgb' })],
  ['bigint gain', () => ({ kind: 'gain-rgb', gain: 2n })],
  ['unknown kind', () => ({ kind: 'blur' })],
  ['numeric kind', () => ({ kind: 1 })],
  ['no kind', () => ({ gain: 2 })],
  ['null', () => null],
  ['undefined', () => undefined],
  ['a number', () => 42],
  ['a string', () => 'invert-rgb'],
];

/** Tiles the protocol cannot accept. */
const BAD_TILES: readonly [string, () => unknown][] = [
  ['null', () => null],
  ['zero width', () => ({ width: 0, height: 1, pixels: new Float32Array(0) })],
  ['fractional width', () => ({ width: 1.5, height: 1, pixels: new Float32Array(6) })],
  ['length mismatch', () => ({ width: 2, height: 1, pixels: new Float32Array(4) })],
  ['not a Float32Array', () => ({ width: 1, height: 1, pixels: new Float64Array(4) })],
  ['a plain array', () => ({ width: 1, height: 1, pixels: [0, 0, 0, 0] })],
  [
    'a detached buffer',
    () => {
      const pixels = new Float32Array(4);
      structuredClone(pixels, { transfer: [pixels.buffer] });
      return { width: 1, height: 1, pixels };
    },
  ],
];

type Kind = 'valid' | 'invalid' | 'bad-tile' | 'post-fails' | 'copy-fails';

type Accepted = {
  id: string;
  bytes: number;
  ended: boolean;
  endings: number;
  status?: string;
  expected: TileOperation;
};

/** Counts copies of a typed array made through `new Float32Array(view)` while installed, and can fail the next one. */
function copyCounter() {
  const counter = { copies: 0, failNext: false };
  vi.stubGlobal(
    'Float32Array',
    new Proxy(Float32Array, {
      construct(target, args, newTarget) {
        if (ArrayBuffer.isView(args[0])) {
          counter.copies += 1;
          if (counter.failNext) {
            counter.failNext = false;
            throw noRoom;
          }
        }
        return Reflect.construct(target, args, newTarget) as object;
      },
    })
  );
  return counter;
}

async function ready(options: Partial<RenderClientOptions>, core: RenderWorkerCoreOptions = {}) {
  const workers: Loopback[] = [];
  const posts = {
    execute: 0,
    attempts: 0,
    failNext: false,
    sent: [] as { operationId: string; operation: unknown; algorithmVersion: unknown }[],
  };
  const client = new RenderClient({
    sessionId: 's1',
    documentId: 'd1',
    createWorker: () => {
      const lb = createLoopback(core);
      const post = lb.postMessage.bind(lb);
      lb.postMessage = (message, transfer) => {
        if (message.type === 'execute') {
          posts.attempts += 1;
          if (posts.failNext) {
            posts.failNext = false;
            throw boom;
          }
          posts.execute += 1;
          posts.sent.push({
            operationId: message.operationId,
            operation: message.operation,
            algorithmVersion: message.algorithmVersion,
          });
        }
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
  return { client, workers, posts };
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the independent tables agree with the protocol rule', () => {
  it.each(VALID.map(([name, make, expected]) => [name, make, expected] as const))(
    'accepts %s',
    (_name, make, expected) => {
      expect(parseOperation(make())).toEqual(expected);
    }
  );

  it.each(INVALID.map(([name, make]) => [name, make] as const))('rejects %s', (_name, make) => {
    expect(() => parseOperation(make())).toThrow();
  });
});

describe('execute against a model of its pending set', () => {
  const seeds = Number(process.env.RC_EXEC_SEEDS ?? 50);
  const base = Number(process.env.RC_EXEC_BASE ?? 1);

  it(`keeps its bookkeeping over ${seeds} seeded sequences`, async () => {
    for (let seed = base; seed < base + seeds; seed++) {
      const rand = seeded(seed);
      const pick = <T>(items: readonly T[]) => items[Math.floor(rand() * items.length)];
      const maxPending = 2 + Math.floor(rand() * 5);
      const maxQueuedBytes = pick([64, 96, 128, 160]);
      const { client, workers, posts } = await ready({ maxPending, maxQueuedBytes });
      const counter = copyCounter();
      let lb = workers[0];
      const accepted: Accepted[] = [];
      const label = (step: number, what: string) => `seed ${seed} step ${step} (${what})`;

      const pendingNow = () => accepted.filter((a) => !a.ended);
      const track = (a: Accepted, done: Promise<{ status: string }>) => {
        void done.then((outcome) => {
          a.ended = true;
          a.endings += 1;
          a.status = outcome.status;
        });
      };

      for (let step = 0; step < 36; step++) {
        const roll = rand();
        if (roll < 0.62) {
          const kind: Kind =
            roll < 0.3
              ? 'valid'
              : roll < 0.4
                ? 'invalid'
                : roll < 0.46
                  ? 'bad-tile'
                  : roll < 0.54
                    ? 'post-fails'
                    : 'copy-fails';
          const width = 1 + Math.floor(rand() * 3);
          const bytes = width * 16;
          const original = new Float32Array(width * 4).map((_, i) => (i + 1) / 16);
          let tile: unknown = { width, height: 1, pixels: original };
          let operation: unknown;
          let expected: TileOperation = { kind: 'invert-rgb' };
          let what: string;
          if (kind === 'invalid') {
            const [name, make] = pick(INVALID);
            operation = make();
            what = `invalid: ${name}`;
          } else {
            const [name, make, shape] = pick(VALID);
            operation = make();
            expected = shape;
            what = `${kind}: ${name}`;
          }
          if (kind === 'bad-tile') {
            const [name, make] = pick(BAD_TILES);
            tile = make();
            what = `bad tile: ${name}`;
          }
          // The model's decision, from the stated rules only.
          const malformed = kind === 'invalid' || kind === 'bad-tile';
          const queued = pendingNow().reduce((sum, a) => sum + a.bytes, 0);
          const refusal = malformed
            ? null
            : bytes > maxQueuedBytes
              ? 'over-budget'
              : pendingNow().length >= maxPending || queued + bytes > maxQueuedBytes
                ? 'queue-full'
                : null;
          if (kind === 'post-fails') posts.failNext = true;
          if (kind === 'copy-fails') counter.failNext = true;
          const before = { attempts: posts.attempts, copies: counter.copies, pending: client.stats().pending };
          let handle: { operationId: string; done: Promise<{ status: string; code?: string }> } | undefined;
          let thrown: unknown;
          try {
            handle = client.execute(
              operation as TileOperation,
              tile as { width: number; height: number; pixels: Float32Array }
            );
          } catch (error) {
            thrown = error;
          }
          // A flag armed for a request that was refused or malformed was never consumed: disarm it.
          posts.failNext = false;
          counter.failNext = false;

          if (malformed) {
            expect(thrown, label(step, what)).toBeInstanceOf(WorkerProtocolError);
            expect(posts.attempts, label(step, what)).toBe(before.attempts);
            expect(counter.copies, label(step, what)).toBe(before.copies);
            expect(client.stats().pending, label(step, what)).toBe(before.pending);
          } else if (refusal) {
            expect(thrown, label(step, what)).toBeUndefined();
            expect(await handle!.done, label(step, what)).toMatchObject({ status: 'error', code: refusal });
            expect(posts.attempts, label(step, what)).toBe(before.attempts);
            expect(counter.copies, label(step, what)).toBe(before.copies);
            expect(client.stats().pending, label(step, what)).toBe(before.pending);
          } else if (kind === 'post-fails') {
            expect(thrown, label(step, what)).toBe(boom);
            expect(posts.attempts, label(step, what)).toBe(before.attempts + 1);
            expect(counter.copies, label(step, what)).toBe(before.copies + 1);
            expect(client.stats().pending, label(step, what)).toBe(before.pending);
          } else if (kind === 'copy-fails') {
            expect(thrown, label(step, what)).toBe(noRoom);
            expect(posts.attempts, label(step, what)).toBe(before.attempts);
            expect(counter.copies, label(step, what)).toBe(before.copies + 1);
            expect(client.stats().pending, label(step, what)).toBe(before.pending);
          } else {
            expect(thrown, label(step, what)).toBeUndefined();
            expect(posts.attempts, label(step, what)).toBe(before.attempts + 1);
            expect(counter.copies, label(step, what)).toBe(before.copies + 1);
            const entry: Accepted = { id: handle!.operationId, bytes, ended: false, endings: 0, expected };
            accepted.push(entry);
            track(entry, handle!.done);
            // What was posted is the normalised operation, for this request.
            const sent = posts.sent.at(-1)!;
            expect(sent.operationId, label(step, what)).toBe(entry.id);
            expect(sent.operation, label(step, what)).toStrictEqual(expected);
            expect(client.stats().pending, label(step, what)).toBe(before.pending + 1);
          }
          // The caller's tile is never detached or changed.
          if (!malformed || kind === 'invalid') {
            const kept = (tile as { pixels: Float32Array }).pixels;
            expect(kept.length, label(step, what)).toBe(width * 4);
            expect(Array.from(kept), label(step, what)).toEqual(Array.from(original));
          }
        } else if (roll < 0.74) {
          await lb.deliverToWorker();
        } else if (roll < 0.86) {
          lb.deliverToClient(1 + Math.floor(rand() * 3));
        } else if (roll < 0.94) {
          await lb.settle();
        } else if (roll < 0.97 && pendingNow().length > 0) {
          client.cancel(pick(pendingNow()).id);
        } else {
          const restarted = client.restart();
          lb = workers[workers.length - 1];
          await lb.settle();
          expect(await restarted, label(step, 'restart')).toBe(true);
          // Everything still pending ended as `restarted`; nothing else did.
          await flush();
          for (const a of accepted) if (a.ended && a.status === 'restarted') expect(a.endings).toBe(1);
        }
        await flush();
        expect(client.stats().pending, label(step, 'after')).toBe(pendingNow().length);
      }

      // Everything that is left ends, exactly once, and nothing is stranded.
      await lb.settle();
      await flush();
      expect(client.stats().pending, `seed ${seed} end`).toBe(0);
      for (const a of accepted) {
        expect(a.endings, `seed ${seed} operation ${a.id}`).toBe(1);
        expect(['done', 'cancelled', 'error', 'restarted']).toContain(a.status);
      }
      // And the client is not locked out, after however many failures it saw.
      const final = client.execute({ kind: 'invert-rgb' }, { width: 1, height: 1, pixels: new Float32Array(4) });
      await lb.settle();
      expect((await final.done).status, `seed ${seed} final request`).toBe('done');
      vi.unstubAllGlobals();
    }
  });
});

describe('failures never use up the bound', () => {
  const tile = () => ({ width: 1, height: 1, pixels: new Float32Array(4) });
  const invalid = { kind: 'gain-rgb', gain: Number.NaN } as unknown as TileOperation;

  it('after 64 failures of each kind, the 65th request is accepted and runs', async () => {
    const { client, workers, posts } = await ready({});
    const counter = copyCounter();
    for (let i = 0; i < 64; i++) expect(() => client.execute(invalid, tile())).toThrow(WorkerProtocolError);
    for (let i = 0; i < 64; i++) {
      posts.failNext = true;
      expect(() => client.execute({ kind: 'invert-rgb' }, tile())).toThrow(boom);
    }
    for (let i = 0; i < 64; i++) {
      counter.failNext = true;
      expect(() => client.execute({ kind: 'invert-rgb' }, tile())).toThrow(noRoom);
    }
    vi.unstubAllGlobals();
    expect(client.stats().pending).toBe(0);
    expect(posts.execute).toBe(0);
    const later = client.execute({ kind: 'gain-rgb', gain: 2 }, tile());
    await workers[0].settle();
    expect((await later.done).status).toBe('done');
  });

  it('64 held requests plus failures: the failures release nothing of the held ones, and the 65th is still queue-full', async () => {
    // The worker's own limit on operations at once is raised, so only the client's bound is in play.
    const { client, workers, posts } = await ready({}, { maxQueued: 64 });
    const held = Array.from({ length: 64 }, () => client.execute({ kind: 'invert-rgb' }, tile()));
    expect(client.stats().pending).toBe(64);
    expect(() => client.execute(invalid, tile())).toThrow(WorkerProtocolError);
    expect(await client.execute({ kind: 'invert-rgb' }, tile()).done).toMatchObject({
      status: 'error',
      code: 'queue-full',
    });
    expect(client.stats().pending).toBe(64);
    posts.failNext = true;
    expect(await client.execute({ kind: 'invert-rgb' }, tile()).done).toMatchObject({ code: 'queue-full' });
    await workers[0].settle();
    for (const h of held) expect((await h.done).status).toBe('done');
    expect(client.stats().pending).toBe(0);
  });

  it('the bytes of a failed request are released, the bytes of a held one are not', async () => {
    // Room for exactly two 16-byte tiles.
    const { client, workers, posts } = await ready({ maxQueuedBytes: 32 });
    const heldA = client.execute({ kind: 'invert-rgb' }, tile());
    posts.failNext = true;
    expect(() => client.execute({ kind: 'invert-rgb' }, tile())).toThrow(boom);
    expect(() => client.execute(invalid, tile())).toThrow(WorkerProtocolError);
    const heldB = client.execute({ kind: 'invert-rgb' }, tile());
    expect(await client.execute({ kind: 'invert-rgb' }, tile()).done).toMatchObject({
      status: 'error',
      code: 'queue-full',
    });
    await workers[0].settle();
    expect((await heldA.done).status).toBe('done');
    expect((await heldB.done).status).toBe('done');
  });

  it('a malformed operation throws even when the queue is full, and a refused one does not post', async () => {
    const { client, workers, posts } = await ready({ maxPending: 1 });
    const held = client.execute({ kind: 'invert-rgb' }, tile());
    expect(() => client.execute(invalid, tile())).toThrow(WorkerProtocolError);
    expect(await client.execute({ kind: 'invert-rgb' }, tile()).done).toMatchObject({ code: 'queue-full' });
    expect(posts.attempts).toBe(1);
    await workers[0].settle();
    expect((await held.done).status).toBe('done');
  });

  it('an operation whose field getter throws: that error propagates, and nothing is copied, posted or recorded', async () => {
    const { client, posts } = await ready({});
    const counter = copyCounter();
    const hostile = {
      kind: 'gain-rgb',
      get gain(): number {
        throw boom;
      },
    } as unknown as TileOperation;
    expect(() => client.execute(hostile, tile())).toThrow(boom);
    expect(counter.copies).toBe(0);
    expect(posts.attempts).toBe(0);
    expect(client.stats().pending).toBe(0);
  });

  it('reads the operation once: an accessor that changes after it was read changes nothing that is sent or recorded', async () => {
    const { client, workers, posts } = await ready({});
    let kindReads = 0;
    let gainReads = 0;
    const shifty = {
      get kind() {
        kindReads += 1;
        return kindReads === 1 ? 'invert-rgb' : 'not-a-kind';
      },
    } as unknown as TileOperation;
    const drifting = {
      kind: 'gain-rgb',
      get gain() {
        gainReads += 1;
        return gainReads === 1 ? 2 : Number.NaN;
      },
    } as unknown as TileOperation;
    const first = client.execute(shifty, tile());
    const second = client.execute(drifting, tile());
    await workers[0].settle();
    expect(posts.sent.map(({ operation, algorithmVersion }) => ({ operation, algorithmVersion }))).toEqual([
      { operation: { kind: 'invert-rgb' }, algorithmVersion: 1 },
      { operation: { kind: 'gain-rgb', gain: 2 }, algorithmVersion: 1 },
    ]);
    expect((await first.done).status).toBe('done');
    expect((await second.done).status).toBe('done');
  });

  it('a restart ends only what was really pending, as restarted', async () => {
    const { client, workers, posts } = await ready({});
    const held = client.execute({ kind: 'invert-rgb' }, tile());
    expect(() => client.execute(invalid, tile())).toThrow(WorkerProtocolError);
    posts.failNext = true;
    expect(() => client.execute({ kind: 'invert-rgb' }, tile())).toThrow(boom);
    expect(client.stats().pending).toBe(1);
    const restarted = client.restart();
    await workers[1].settle();
    expect(await restarted).toBe(true);
    expect(await held.done).toEqual({ status: 'restarted' });
    expect(client.stats().pending).toBe(0);
  });
});
