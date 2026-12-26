/**
 * PEWORK-1525: what the render client's tile, grid, revision and cancellation bookkeeping does around a thrown
 * `postMessage`, pinned with small deterministic scenarios on a scripted worker whose post throws once for one message
 * type. They sit beside the seeded model test and the transport-failure characterisation, and each one names the kind of
 * change that would break it.
 *
 * Reading of the stated definition: the client believes the worker holds a tile, a grid or a revision only after
 * `postMessage` ACCEPTED the composite that carried it. A thrown post is rethrown to the caller of `composite`, or, for a
 * resend after `unknown-tile`, ends that one operation as `failed`; either way nothing the client believed before the
 * post changes. A cancel is believed sent only after its post was accepted. Not shown here, because the scripted worker
 * cannot show it: a real `postMessage` can also lose a message silently, and answers on a later task, never inside the post.
 *
 * Cheap and deterministic; lives under src/, so no meta-test registration is needed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UploadTile } from '../../contracts/worker-protocol';
import { WORKER_PROTOCOL_VERSION } from '../../contracts/worker-protocol';
import { type CompositeInput, type CompositeInputTile, RenderClient, type WorkerLike } from '../render-client';

const ids = { sessionId: 's1', documentId: 'd1' };
/** Tiles are 3 wide and 2 high, so every tile holds 24 samples (96 bytes). */
const gridA = { width: 3, height: 2, tileSize: 3 };
const gridB = { width: 6, height: 2, tileSize: 3 };
const gridC = { width: 9, height: 2, tileSize: 3 };
const boom = new Error('DataCloneError: scripted');

const tile = (tileId: string, tileVersion = 1, tx = 0): UploadTile => ({
  tx,
  ty: 0,
  content: new Float32Array(3 * 2 * 4),
  tileId,
  tileVersion,
});
const input = (revision: number, grid: CompositeInput['grid'], tiles: CompositeInputTile[]): CompositeInput => ({
  revision,
  grid,
  spec: { mode: 'translate', dx: 0, dy: 0, tiles },
});

type Posted = { type: string; operationId?: string; spec?: { tiles: Record<string, unknown>[] } };

function scripted() {
  const sent: Posted[] = [];
  const armed = new Set<string>();
  const worker: WorkerLike = {
    postMessage(message) {
      const type = (message as { type: string }).type;
      if (armed.delete(type)) throw boom;
      sent.push(message as unknown as Posted);
    },
    onmessage: null,
    onerror: null,
    terminate() {},
  };
  return { worker, sent, failNext: (type: string) => armed.add(type) };
}

async function ready(options: { maxQueuedBytes?: number } = {}) {
  const s = scripted();
  const client = new RenderClient({ ...ids, createWorker: () => s.worker, ...options });
  const started = client.start();
  const reply = (data: object) =>
    s.worker.onmessage?.({ data: { ...ids, generation: client.getGeneration(), ...data } });
  reply({ type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION });
  expect(await started).toBe(true);
  const composites = () => s.sent.filter((m) => m.type === 'composite');
  const last = () => composites().at(-1)!.spec!.tiles;
  const hasContent = (t: Record<string, unknown> | undefined) => t !== undefined && 'content' in t;
  const unknownTile = (operationId: string, revision: number, tileId: string, tileVersion = 1, tx = 0) =>
    reply({
      type: 'refused',
      operationId,
      revision,
      reason: 'unknown-tile',
      tile: null,
      unknownTiles: [{ tx, ty: 0, tileId, tileVersion }],
    });
  const frame = (operationId: string, revision: number, grid = gridA) =>
    reply({
      type: 'frame',
      operationId,
      revision,
      path: 'cpu',
      deviceGeneration: 0,
      width: grid.width,
      height: grid.height,
      pixels: new Float32Array(grid.width * grid.height * 4),
      presented: false,
      stats: {
        tilesWithContent: 0,
        tilesReferenced: 0,
        gpu: null,
        canvas: null,
        tileStore: { budgetBytes: 1, bytes: 0, entries: 0, evictions: 0 },
      },
    });
  const accept = (operationId: string) => reply({ type: 'accepted', operationId });
  return { ...s, client, reply, composites, last, hasContent, unknownTile, frame, accept };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The ending of an operation if it has one already, else a marker; a broken client then fails here, not by timing out. */
const endOf = <T>(done: Promise<T>) => Promise.race<T | 'still pending'>([done, Promise.resolve('still pending')]);

const thrower = (value: unknown): never => {
  throw value;
};

describe('a thrown post leaves what the worker is believed to hold as it was', () => {
  it('a failed grid change keeps the record of the grid the worker still has', async () => {
    const r = await ready();
    r.client.composite(input(1, gridA, [tile('t')]));
    r.failNext('composite');
    expect(() => r.client.composite(input(2, gridB, [tile('t')]))).toThrow(boom);
    // The worker never saw the other grid, so its store still holds `t`: a reference, not another upload.
    r.client.composite(input(3, gridA, [tile('t')]));
    expect(r.hasContent(r.last()[0])).toBe(false);
    expect(r.client.tileStats()).toMatchObject({ uploads: 1, references: 1, trackedIds: 1 });
  });

  it('a failed copy before the post changes nothing either', async () => {
    const r = await ready();
    r.client.composite(input(1, gridA, [tile('t')]));
    const real = Float32Array;
    const copies = { fail: false };
    vi.stubGlobal(
      'Float32Array',
      new Proxy(real, {
        construct(target, args, newTarget) {
          if (copies.fail && ArrayBuffer.isView(args[0])) {
            copies.fail = false;
            throw new RangeError('Array buffer allocation failed');
          }
          return Reflect.construct(target, args, newTarget) as object;
        },
      })
    );
    copies.fail = true;
    expect(() => r.client.composite(input(2, gridB, [tile('t'), tile('u', 1, 1)]))).toThrow(RangeError);
    copies.fail = false;
    expect(r.client.stats().pending).toBe(1);
    vi.unstubAllGlobals();
    r.client.composite(input(3, gridA, [tile('t')]));
    expect(r.hasContent(r.last()[0])).toBe(false);
    expect(r.client.tileStats()).toMatchObject({ uploads: 1, references: 1, trackedIds: 1 });
  });

  it('a successful grid change drops every tile the new grid did not upload again', async () => {
    const r = await ready();
    r.client.composite(input(1, gridB, [tile('a'), tile('b', 1, 1)]));
    r.client.composite(input(2, gridC, [tile('a')]));
    // The worker cleared its store when the grid changed, so only `a` is held now.
    expect(r.client.tileStats().trackedIds).toBe(1);
    r.client.composite(input(3, gridC, [tile('b', 1, 1)]));
    expect(r.hasContent(r.last()[0])).toBe(true);
  });

  it('a revision that was posted stays the highest after a lower one is posted', async () => {
    const r = await ready();
    r.client.composite(input(5, gridA, [tile('x')]));
    const lower = r.client.composite(input(4, gridA, [tile('y')]));
    // Resending revision 4 would break the order the worker already saw (5).
    r.unknownTile(lower.operationId, 4, 'y');
    expect(r.composites()).toHaveLength(2);
    expect(await endOf(lower.done)).toEqual({ status: 'stale', revision: 4, newerRevision: 5 });
  });

  it('anonymous tiles are neither identified uploads nor remembered', async () => {
    const r = await ready();
    const anonymous = (tx = 0) => ({ tx, ty: 0, content: new Float32Array(3 * 2 * 4) });
    r.client.composite(input(1, gridA, [anonymous()]));
    r.client.composite(input(2, gridA, [anonymous()]));
    expect(r.client.tileStats()).toEqual({ uploads: 0, references: 0, resends: 0, trackedIds: 0 });
    expect(r.composites().every((m) => m.spec!.tiles.every((t) => 'content' in t))).toBe(true);
  });

  it('a refused resend does not forget a newer upload of the same id', async () => {
    // Room for two uploads at once. The first composite uploads `t` at version 1, the second references it, and the third
    // replaces it with version 2.
    const r = await ready({ maxQueuedBytes: 2 * 3 * 2 * 4 * 4 });
    r.client.composite(input(1, gridA, [tile('t', 1)]));
    const second = r.client.composite(input(5, gridA, [tile('t', 1)]));
    r.client.composite(input(3, gridA, [tile('t', 2)]));
    // Revision 5 is still the highest, so the second may be resent, but its content no longer fits beside the other two.
    r.unknownTile(second.operationId, 5, 't', 1);
    expect(await endOf(second.done)).toMatchObject({ status: 'error', code: 'queue-full' });
    // The worker still holds `t` at version 2: the refusal must not have made the client forget it.
    r.client.composite(input(6, gridA, [tile('t', 2)]));
    expect(r.hasContent(r.last()[0])).toBe(false);
  });
});

describe('what a thrown post had queued', () => {
  it('a failed composite send gives back its queued bytes, so the next upload fits', async () => {
    // Room for exactly one tile's content (24 samples of 4 bytes) at a time.
    const r = await ready({ maxQueuedBytes: 3 * 2 * 4 * 4 });
    r.failNext('composite');
    expect(() => r.client.composite(input(1, gridA, [tile('t')]))).toThrow(boom);
    expect(r.client.stats().pending).toBe(0);
    const next = r.client.composite(input(2, gridA, [tile('t')]));
    expect(await endOf(next.done)).toBe('still pending');
    expect(r.client.stats().pending).toBe(1);
    expect(r.composites()).toHaveLength(1);
  });

  it('a failed resend gives back its queued bytes, so the next upload fits', async () => {
    const r = await ready({ maxQueuedBytes: 3 * 2 * 4 * 4 });
    const run = r.client.composite(input(1, gridA, [tile('t')]));
    r.failNext('composite');
    r.unknownTile(run.operationId, 1, 't');
    expect(await endOf(run.done)).toMatchObject({ status: 'failed' });
    const next = r.client.composite(input(2, gridA, [tile('t')]));
    expect(await endOf(next.done)).toBe('still pending');
    expect(r.composites()).toHaveLength(2);
  });
});

describe('a resend whose post throws', () => {
  it('ends only that operation, as failed, with the transport message', async () => {
    const r = await ready();
    const other = r.client.composite(input(1, gridA, [tile('u')]));
    const run = r.client.composite(input(2, gridA, [tile('t')]));
    r.failNext('composite');
    r.unknownTile(run.operationId, 2, 't');
    expect(await endOf(run.done)).toEqual({ status: 'failed', message: boom.message });
    expect(r.client.stats().pending).toBe(1);
    // The untouched operation still ends normally, on its own answer.
    r.accept(other.operationId);
    r.frame(other.operationId, 1);
    expect(await endOf(other.done)).toMatchObject({ status: 'frame' });
    expect(r.client.stats().pending).toBe(0);
  });

  it('is still a failure, with some message, when the thrown value is not an Error', async () => {
    const r = await ready();
    const run = r.client.composite(input(1, gridA, [tile('t')]));
    r.worker.postMessage = () => thrower('refused by the platform');
    r.unknownTile(run.operationId, 1, 't');
    expect(await endOf(run.done)).toEqual({ status: 'failed', message: expect.any(String) });
    expect(r.client.stats().pending).toBe(0);
  });
});

describe('a cancel whose post throws', () => {
  it('is rethrown, leaves the operation pending and not cancelled, and can be sent again', async () => {
    const r = await ready();
    const run = r.client.composite(input(1, gridA, [tile('t')]));
    r.accept(run.operationId);
    r.failNext('cancel');
    expect(() => r.client.cancel(run.operationId)).toThrow(boom);
    expect(r.client.stats().pending).toBe(1);
    expect(r.sent.filter((m) => m.type === 'cancel')).toHaveLength(0);

    r.client.cancel(run.operationId);
    expect(r.sent.filter((m) => m.type === 'cancel').map((m) => m.operationId)).toEqual([run.operationId]);
    r.frame(run.operationId, 1);
    expect(await endOf(run.done)).toEqual({ status: 'cancelled' });
  });

  it('does not undo a cancellation that was sent: a second sent cancel leaves the operation cancelled', async () => {
    const r = await ready();
    const run = r.client.composite(input(1, gridA, [tile('t')]));
    r.accept(run.operationId);
    r.client.cancel(run.operationId);
    r.client.cancel(run.operationId);
    r.frame(run.operationId, 1);
    expect(await endOf(run.done)).toEqual({ status: 'cancelled' });
  });

  it('does not stop a result the worker was never asked to withhold from being used', async () => {
    const r = await ready();
    const run = r.client.composite(input(1, gridA, [tile('t')]));
    r.accept(run.operationId);
    r.failNext('cancel');
    expect(() => r.client.cancel(run.operationId)).toThrow(boom);
    r.frame(run.operationId, 1);
    expect(await endOf(run.done)).toMatchObject({ status: 'frame', frame: { afterCancel: false } });
  });

  it('after a resend it is sent under the resend operation ID, and a later sent cancel still wins', async () => {
    const r = await ready();
    const run = r.client.composite(input(1, gridA, [tile('t')]));
    r.unknownTile(run.operationId, 1, 't');
    const resent = r.composites()[1]!.operationId!;
    expect(resent).not.toBe(run.operationId);
    r.failNext('cancel');
    expect(() => r.client.cancel(run.operationId)).toThrow(boom);
    r.client.cancel(run.operationId);
    expect(r.sent.filter((m) => m.type === 'cancel').map((m) => m.operationId)).toEqual([resent]);
    r.accept(resent);
    r.frame(resent, 1);
    expect(await endOf(run.done)).toEqual({ status: 'cancelled' });
  });
});

describe('a composite whose post throws', () => {
  it('does not disturb an operation already pending, which still ends on its own answer', async () => {
    const r = await ready();
    const earlier = r.client.composite(input(1, gridA, [tile('x')]));
    r.failNext('composite');
    expect(() => r.client.composite(input(2, gridA, [tile('y')]))).toThrow(boom);
    expect(r.client.stats().pending).toBe(1);
    r.accept(earlier.operationId);
    r.frame(earlier.operationId, 1);
    expect(await endOf(earlier.done)).toMatchObject({ status: 'frame' });
    expect(r.client.stats().pending).toBe(0);
  });
});
