/**
 * PEWORK-312: what the render client does when `worker.postMessage` itself THROWS (a DataCloneError, a worker that died
 * between the state check and the post). Cheap deterministic fake workers; no real Worker.
 *
 * Reading of render-client.ts: `composite` already deletes its pending entry and rethrows when the post throws, but the
 * other entry points do not, and `postComposite` records its sent-state BEFORE the post:
 *   start()          posts inside the Promise executor: a throw REJECTS the promise (the contract is a boolean), the start
 *                    timer and the half-started worker stay until the timeout.
 *   execute()        FIXED (PEWORK-1483): releases its pending entry and rethrows.
 *   composite()      keeps the revision and tile ids it believed it sent, so the next composite sends a REFERENCE to
 *                    content the worker never received (healed, at the cost of a round trip, by the `unknown-tile`
 *                    resend: see the control below), skews `tileStats()`, and an older operation can be called `stale`
 *                    by a revision that never left.
 *   attachCanvas()   rejects (the contract is a boolean) and leaves `canvasPosted` set, so a retry is refused as
 *                    "already attached" although the worker holds no canvas.
 *   probeCapabilities() rejects instead of answering null (its documented "cannot answer").
 *   dispose()        throws before it tears anything down, so disposal is not terminal.
 *
 * Passing tests are controls that hold today (the success paths, the existing composite cleanup, the self-healing
 * reference resend, the caller-array fault classification, restart after a failed start). The `it.fails` tripwires pin
 * the defects: they pass while the defect exists and fail the day it is fixed, and the owner then flips them to `it`. A
 * candidate patch is in the PEWORK-312 evidence. A failed cancel post keeps the operation pending without recording
 * a new cancellation. These tests do not establish that
 * product code can reach these throws today (source-derived), what a transferred canvas looks like after a thrown post
 * (the browser decides; nothing here promises it stays usable), or that a caller's arrays are transferred at all: the
 * client copies tile content, so a thrown post cannot detach the caller's arrays (not asserted: the fake never transfers).
 */
import { describe, expect, it } from 'vitest';

import type { UploadTile } from '../../contracts/worker-protocol';
import { WORKER_PROTOCOL_VERSION, WorkerProtocolError } from '../../contracts/worker-protocol';
import { type CompositeInput, type CompositeOutcome, RenderClient, type WorkerLike } from '../render-client';

const ids = { sessionId: 's1', documentId: 'd1' };
const gridA = { width: 3, height: 2, tileSize: 3 };
const gridB = { width: 6, height: 2, tileSize: 3 };
const tile = (tileId = 't', tileVersion = 1): UploadTile => ({
  tx: 0,
  ty: 0,
  content: new Float32Array(3 * 2 * 4),
  tileId,
  tileVersion,
});
const composite = (revision: number, grid = gridA, tiles: UploadTile[] = [tile()]): CompositeInput => ({
  revision,
  grid,
  spec: { mode: 'translate', dx: 0, dy: 0, tiles },
});
const pixels = () => ({ width: 2, height: 2, pixels: new Float32Array(2 * 2 * 4) });
const boom = new Error('DataCloneError: could not clone');

type Posted = { type: string; operationId?: string; revision?: number; spec?: { tiles: Record<string, unknown>[] } };

/** A scripted worker whose `postMessage` throws for the message types the test arms, once each. */
function faulty() {
  const sent: Posted[] = [];
  const armed = new Set<string>();
  const state = { terminated: 0, attempts: [] as string[] };
  const worker: WorkerLike = {
    postMessage(message) {
      const type = (message as { type: string }).type;
      state.attempts.push(type);
      if (armed.delete(type)) throw boom;
      sent.push(message as unknown as Posted);
    },
    onmessage: null,
    onerror: null,
    terminate() {
      state.terminated++;
    },
  };
  return { worker, sent, state, failNext: (type: string) => armed.add(type) };
}

async function ready(options: { startTimeoutMs?: number; maxTrackedTileIds?: number } = {}) {
  const f = faulty();
  const client = new RenderClient({ ...ids, createWorker: () => f.worker, ...options });
  const started = client.start();
  const identity = () => ({ ...ids, generation: client.getGeneration() });
  f.worker.onmessage?.({ data: { ...identity(), type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION } });
  expect(await started).toBe(true);
  const reply = (data: object) => f.worker.onmessage?.({ data: { ...identity(), ...data } });
  const unknownTile = (operationId: string, revision: number) =>
    reply({
      type: 'refused',
      operationId,
      revision,
      reason: 'unknown-tile',
      tile: null,
      unknownTiles: [{ tx: 0, ty: 0, tileId: 't', tileVersion: 1 }],
    });
  const composites = () => f.sent.filter((m) => m.type === 'composite');
  return { ...f, client, reply, unknownTile, composites, identity };
}

const outcomeOf = (done: Promise<CompositeOutcome>) => done;

describe('controls: the paths that already hold', () => {
  it('start, execute, composite and dispose work when nothing throws', async () => {
    const r = await ready();
    const run = r.client.execute({ kind: 'invert-rgb' }, pixels());
    expect(r.sent.some((m) => m.type === 'execute')).toBe(true);
    expect(r.client.stats().pending).toBe(1);
    const composed = r.client.composite(composite(1));
    expect(r.composites()).toHaveLength(1);
    r.client.dispose();
    expect(await run.done).toEqual({ status: 'restarted' });
    expect(await composed.done).toEqual({ status: 'restarted' });
    expect(r.state.terminated).toBeGreaterThan(0);
  });

  it('composite already cleans up when the post throws: the original error is rethrown and nothing is left pending', async () => {
    const r = await ready();
    r.failNext('composite');
    expect(() => r.client.composite(composite(1))).toThrow(boom);
    expect(r.client.stats().pending).toBe(0);
  });

  it('a malformed composite request is a WorkerProtocolError and sends nothing; a transport failure is NOT one', async () => {
    const r = await ready();
    expect(() => r.client.composite({ ...composite(1), revision: 1.5 })).toThrow(WorkerProtocolError);
    expect(r.composites()).toHaveLength(0);
    r.failNext('composite');
    let thrown: unknown;
    try {
      r.client.composite(composite(2));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(boom);
    expect(thrown).not.toBeInstanceOf(WorkerProtocolError);
  });

  it('a malformed request records nothing: the next valid composite still uploads its content', async () => {
    const r = await ready();
    expect(() => r.client.composite({ ...composite(1), revision: 1.5 })).toThrow(WorkerProtocolError);
    r.client.composite(composite(2));
    expect(Object.keys(r.composites()[0].spec!.tiles[0])).toContain('content');
  });

  it('a reference to an evicted worker tile is healed by resending its content', async () => {
    const r = await ready();
    r.client.composite(composite(1));
    const second = r.client.composite(composite(2));
    expect(Object.keys(r.composites()[1].spec!.tiles[0])).not.toContain('content');
    r.unknownTile(second.operationId, 2);
    expect(r.composites()).toHaveLength(3);
    expect(Object.keys(r.composites()[2].spec!.tiles[0])).toContain('content');
    expect(r.client.tileStats().resends).toBe(1);
  });

  it('preserves pending work and allows a resend when the cancel post throws', async () => {
    const r = await ready();
    const run = r.client.composite(composite(1));
    r.failNext('cancel');
    expect(() => r.client.cancel(run.operationId)).toThrow(boom);
    expect(r.client.stats().pending).toBe(1);

    r.unknownTile(run.operationId, 1);
    expect(r.composites()).toHaveLength(2);
    expect(r.client.stats().pending).toBe(1);

    const sentAgain = r.composites()[1]!;
    r.unknownTile(sentAgain.operationId as string, 1);
    expect(await outcomeOf(run.done)).toMatchObject({ status: 'refused', reason: 'unknown-tile' });
    expect(r.client.stats().pending).toBe(0);
  });

  it('keeps an earlier successfully sent cancellation when a repeated post throws', async () => {
    const r = await ready();
    const run = r.client.composite(composite(1));
    r.client.cancel(run.operationId);
    r.failNext('cancel');
    expect(() => r.client.cancel(run.operationId)).toThrow(boom);

    r.unknownTile(run.operationId, 1);
    expect(await outcomeOf(run.done)).toEqual({ status: 'cancelled' });
    expect(r.client.stats().pending).toBe(0);
  });

  it('a failed resend ends the operation and leaves nothing pending', async () => {
    const r = await ready();
    const run = r.client.composite(composite(1));
    r.failNext('composite'); // the resend after unknown-tile
    r.unknownTile(run.operationId, 1);
    const outcome = await outcomeOf(run.done);
    expect(['error', 'failed']).toContain(outcome.status); // WHICH ending is the tripwire below
    expect(r.client.stats().pending).toBe(0);
    r.unknownTile(run.operationId, 1); // a late duplicate reply changes nothing
    expect(r.client.stats().pending).toBe(0);
  });

  it('a resend whose content breaks the sample policy ends as error / invalid-request: that code IS for malformed caller input', async () => {
    const r = await ready();
    const first = r.client.composite(composite(1)); // uploads t at version 1 (valid, scanned); still awaiting its own answer
    const bad = new Float32Array(3 * 2 * 4);
    bad[0] = Number.NaN; // non-finite RGB: breaks the colour policy
    const second = r.client.composite(composite(2, gridA, [{ ...tile(), content: bad }])); // sent as a reference: unscanned
    r.unknownTile(second.operationId, 2); // the resend must now upload the unscanned content
    expect(await outcomeOf(second.done)).toMatchObject({ status: 'error', code: 'invalid-request' });
    expect(r.client.stats().pending).toBe(1); // only `first` is left
    void first;
  });

  it('a resend that cannot copy a caller array detached meanwhile is the CALLER\u2019s fault: error / invalid-request', async () => {
    const r = await ready();
    const content = new Float32Array(3 * 2 * 4);
    r.client.composite(composite(1, gridA, [{ ...tile(), content }]));
    const second = r.client.composite(composite(2, gridA, [{ ...tile(), content }])); // sent as a reference
    structuredClone(content.buffer, { transfer: [content.buffer] }); // the caller detaches its own array
    r.unknownTile(second.operationId, 2); // the resend must copy content that is gone
    expect(await outcomeOf(second.done)).toMatchObject({ status: 'error', code: 'invalid-request' });
  });

  it('after a failed start the client can restart into a new generation and become ready', async () => {
    const f = faulty();
    f.failNext('initialize');
    const client = new RenderClient({ ...ids, createWorker: () => f.worker, startTimeoutMs: 50 });
    await client.start().catch(() => false);
    const second = client.restart();
    f.worker.onmessage?.({
      data: { ...ids, generation: client.getGeneration(), type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION },
    });
    expect(await second).toBe(true);
    expect(client.getGeneration()).toBe(2);
  });
});

describe('KNOWN DEFECTS (it.fails tripwires; flip to it when render-client.ts is fixed)', () => {
  it.fails(
    'start() resolves false when posting initialize throws, instead of rejecting and waiting for the timeout',
    async () => {
      const f = faulty();
      f.failNext('initialize');
      // A long timeout: the answer must come from the failed post itself, not from the start timer expiring.
      const client = new RenderClient({ ...ids, createWorker: () => f.worker, startTimeoutMs: 60_000 });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const slow = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve('still waiting'), 250);
      });
      try {
        expect(await Promise.race([client.start().catch(() => 'rejected'), slow])).toBe(false);
        expect(f.state.terminated).toBeGreaterThan(0); // the half-started worker is ended, not left until the timeout
      } finally {
        clearTimeout(timer);
        client.dispose(); // never leave the 60 s start timer behind
      }
    }
  );

  it('execute() leaves no pending entry when the post throws', async () => {
    const r = await ready();
    r.failNext('execute');
    try {
      r.client.execute({ kind: 'invert-rgb' }, pixels());
    } catch {
      /* a throw or a failed outcome are both acceptable; a leaked entry is not */
    }
    expect(r.client.stats().pending).toBe(0);
  });

  it('a composite whose post threw does not make the next composite send a REFERENCE to content the worker never got', async () => {
    const r = await ready();
    r.failNext('composite');
    expect(() => r.client.composite(composite(1))).toThrow(boom);
    r.client.composite(composite(2)); // same grid, same tile id and version
    const sentTile = r.composites().at(-1)!.spec!.tiles[0];
    expect(Object.keys(sentTile)).toContain('content');
  });

  it('a failed GRID CHANGE does not make the retry on that grid send a reference to content the worker never got', async () => {
    const r = await ready();
    r.client.composite(composite(1, gridA));
    r.failNext('composite');
    expect(() => r.client.composite(composite(2, gridB))).toThrow(boom);
    r.client.composite(composite(3, gridB)); // the grid the failed post tried to introduce
    expect(Object.keys(r.composites().at(-1)!.spec!.tiles[0])).toContain('content');
  });

  it.each([false, true])('updates tile recency only for a successful post (send fails: %s)', async (fails) => {
    const r = await ready({ maxTrackedTileIds: 2 });
    r.client.composite(composite(1, gridB, [tile('a')]));
    r.client.composite(composite(2, gridB, [tile('b')]));
    const send = () => r.client.composite(composite(3, gridB, [tile('a'), { ...tile('c'), tx: 1 }]));

    if (fails) {
      r.failNext('composite');
      expect(send).toThrow(boom);
      expect(r.client.tileStats()).toMatchObject({ references: 0, uploads: 2 });
      r.client.composite(composite(4, gridB, [tile('c')]));
    } else {
      send();
      expect(r.client.tileStats()).toMatchObject({ references: 1, uploads: 3 });
    }

    r.client.composite(composite(5, gridB, [tile('a'), { ...tile('b'), tx: 1 }]));
    const [a, b] = r.composites().at(-1)!.spec!.tiles;
    expect('content' in a).toBe(fails);
    expect('content' in b).toBe(!fails);
    r.client.dispose();
  });

  it('a failed post is not counted as an upload in the tile traffic', async () => {
    const r = await ready();
    r.failNext('composite');
    expect(() => r.client.composite(composite(1))).toThrow(boom);
    r.client.composite(composite(2));
    expect(r.client.tileStats()).toMatchObject({ uploads: 1, references: 0 });
  });

  it('a revision whose post threw does not make an older operation stale', async () => {
    const r = await ready();
    const older = r.client.composite(composite(1));
    r.failNext('composite');
    expect(() => r.client.composite(composite(2))).toThrow(boom); // revision 2 never reached the worker
    r.unknownTile(older.operationId, 1);
    expect(r.composites()).toHaveLength(2); // the original post and the resend of revision 1
  });

  it('a failed resend is not reported as an invalid-request (that code means the CALLER sent something malformed)', async () => {
    const r = await ready();
    const run = r.client.composite(composite(1));
    const unrelated = r.client.execute({ kind: 'invert-rgb' }, pixels());
    r.failNext('composite');
    r.unknownTile(run.operationId, 1);
    expect(await outcomeOf(run.done)).toMatchObject({ status: 'failed' });
    expect(r.client.tileStats()).toMatchObject({ uploads: 1, resends: 0 });
    expect(r.client.stats().pending).toBe(1);
    const next = r.client.composite(composite(2));
    expect(Object.keys(r.composites().at(-1)!.spec!.tiles[0])).toContain('content');
    expect(r.client.stats().pending).toBe(2);
    r.client.dispose();
    expect(await unrelated.done).toEqual({ status: 'restarted' });
    expect(await next.done).toEqual({ status: 'restarted' });
  });

  it.fails(
    'attachCanvas() resolves false when the post throws (its documented "the worker holds no canvas")',
    async () => {
      const r = await ready();
      const canvas = { width: 2, height: 2, [Symbol.toStringTag]: 'OffscreenCanvas' } as unknown as OffscreenCanvas;
      r.failNext('attach-canvas');
      await expect(r.client.attachCanvas(canvas)).resolves.toBe(false);
    }
  );

  it.fails(
    'after a failed attach a FRESH canvas can be attached: it is not refused as "already attached"',
    async () => {
      const r = await ready();
      const canvas = { width: 2, height: 2, [Symbol.toStringTag]: 'OffscreenCanvas' } as unknown as OffscreenCanvas;
      r.failNext('attach-canvas');
      await r.client.attachCanvas(canvas).catch(() => false); // whether it rejects or resolves false is the tripwire above
      // Today: canvasPosted is still true, so this throws although the worker holds no canvas.
      expect(() => void r.client.attachCanvas({ ...canvas } as OffscreenCanvas)).not.toThrow();
    }
  );

  it.fails('probeCapabilities() resolves null when the post throws', async () => {
    const r = await ready();
    r.failNext('probe-capabilities');
    await expect(r.client.probeCapabilities()).resolves.toBeNull();
  });

  it.fails(
    'dispose() is terminal even when the post throws: no exception, the worker ended, pending settled',
    async () => {
      const r = await ready();
      const run = r.client.composite(composite(1));
      r.failNext('dispose');
      expect(() => r.client.dispose()).not.toThrow();
      expect(r.state.terminated).toBeGreaterThan(0);
      expect(await outcomeOf(run.done)).toEqual({ status: 'restarted' });
      expect(r.client.stats().pending).toBe(0);
    }
  );
});
