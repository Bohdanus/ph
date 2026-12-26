/**
 * PEWORK-88 slice 6: stable tile identity across the worker boundary. Over the cloning loopback
 * (real structured-clone transfers), against the worker core directly, and against scripted
 * workers for the client's choices.
 *
 * The fake GPU runner keeps residency by array identity, like the real compositor, and reports
 * uploads and reuse the same way, so these tests see whether references actually reach the
 * compositor as the same arrays.
 */
import { describe, expect, it } from 'vitest';

import {
  assembleTiles,
  compositeNormal,
  compositeNormalTiled,
  premultiply,
  splitIntoTiles,
  translateClone,
  translateCloneTiled,
  type PremulImage,
  type TileStore,
} from '../../backends/cpu/composite-reference';
import type { GpuCompositeRequest, GpuRunResult } from '../../backends/webgpu/composite-gpu';
import {
  type AnonymousTile,
  type CompositeGrid,
  type CompositeTile,
  type UploadTile,
  type WorkerResponse,
  MAX_TILE_STORE_BYTES,
  MIN_TILE_STORE_BYTES,
  WORKER_PROTOCOL_VERSION,
  WorkerProtocolError,
} from '../../contracts/worker-protocol';
import { createRenderWorkerCore } from '../render-worker-core';
import { type CompositeInput, type CompositeOutcome, RenderClient, type WorkerLike } from '../render-client';
import { createLoopback, type Loopback } from './loopback';

const W = 7;
const H = 5;
const TS = 3; // 3 x 2 tiles; the last column is 1 wide and the last row 2 high
const grid = { width: W, height: H, tileSize: TS };
/** Bytes of every tile of one W x H image. */
const IMAGE_BYTES = W * H * 4 * 4;
/** The worker's default tile store budget. */
const DEFAULT_STORE_BYTES = 256 * 1024 * 1024;

function image(seed: number): PremulImage {
  const straight = new Float32Array(W * H * 4);
  let s = seed;
  for (let i = 0; i < straight.length; i++) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const r = s / 2147483648;
    straight[i] = i % 4 === 3 ? r : r * 3 - 0.5;
  }
  return { width: W, height: H, pixels: premultiply(straight) };
}

function tilesOf(img: PremulImage): AnonymousTile[] {
  return [...splitIntoTiles(img, TS)].map(([key, content]) => {
    const [tx, ty] = key.split(',').map(Number);
    return { tx, ty, content };
  });
}

/** Every tile of `img`, identified as `prefix:tx,ty` at `version`. */
function idTiles(img: PremulImage, version: number, prefix: string): UploadTile[] {
  return tilesOf(img).map((t) => ({
    ...t,
    content: t.content as Float32Array,
    tileId: `${prefix}:${t.tx},${t.ty}`,
    tileVersion: version,
  }));
}

/** `base` with the tiles named in `from` taken from another image. */
function mixed(base: PremulImage, other: PremulImage, from: string[]): PremulImage {
  const tiles = splitIntoTiles(base, TS);
  const others = splitIntoTiles(other, TS);
  for (const key of from) tiles.set(key, others.get(key) as Float32Array);
  return assembleTiles(grid, tiles);
}

function fakeDevice(): GPUDevice {
  let resolve!: (info: GPUDeviceLostInfo) => void;
  const device = {
    lost: new Promise<GPUDeviceLostInfo>((r) => {
      resolve = r;
    }),
    destroy() {
      resolve({ reason: 'destroyed', message: '' } as GPUDeviceLostInfo);
    },
  };
  return device as unknown as GPUDevice;
}

/**
 * A fake GPU whose runner keeps residency keyed by array identity, as the cached compositor does:
 * an array it has seen is reused, any other is uploaded. Frames are the CPU reference.
 */
function residentGpu() {
  const resident = new Set<Float32Array>();
  const runs: { arrays: Float32Array[]; uploaded: number; reused: number }[] = [];
  return {
    runs,
    options: {
      lossGraceMs: 1,
      provider: async () => fakeDevice(),
      runner: async (_device: GPUDevice, g: CompositeGrid, request: GpuCompositeRequest): Promise<GpuRunResult> => {
        const stores: TileStore[] = request.mode === 'normal' ? request.layers.map((l) => l.store) : [request.source];
        const arrays = new Set<Float32Array>();
        for (const store of stores) {
          for (let ty = 0; ty * g.tileSize < g.height; ty++) {
            for (let tx = 0; tx * g.tileSize < g.width; tx++) {
              const c = store(tx, ty);
              if (typeof c !== 'string') arrays.add(c);
            }
          }
        }
        let uploaded = 0;
        let reused = 0;
        for (const a of arrays) {
          if (resident.has(a)) reused++;
          else {
            uploaded++;
            resident.add(a);
          }
        }
        runs.push({ arrays: [...arrays], uploaded, reused });
        const result =
          request.mode === 'normal'
            ? compositeNormalTiled(g, request.layers)
            : translateCloneTiled(g, request.source, request.dx, request.dy);
        if (result.status === 'refused') return result;
        const done = {
          status: 'done' as const,
          pixels: assembleTiles(g, result.tiles).pixels,
          banksUsed: 1,
          tilesUploaded: uploaded,
          uploaded,
          reused,
          evicted: 0,
        };
        return done;
      },
    },
  };
}

type Wire = { operationId: string; revision: number; tiles: CompositeTile[]; transfer: Transferable[] };

/** A ready client on the loopback, recording every composite it posts and every reply it gets. */
async function readyClient(lb: Loopback) {
  const wire: Wire[] = [];
  const post = lb.postMessage.bind(lb);
  lb.postMessage = (message, transfer) => {
    if (message.type === 'composite') {
      const { spec } = message;
      const tiles = spec.mode === 'translate' ? spec.tiles : spec.layers.flatMap((l) => l.tiles);
      wire.push({ operationId: message.operationId, revision: message.revision, tiles, transfer });
    }
    post(message, transfer);
  };
  const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => lb });
  const started = client.start();
  await lb.settle();
  expect(await started).toBe(true);
  const delivered: WorkerResponse[] = [];
  const handler = lb.onmessage;
  lb.onmessage = (event) => {
    delivered.push(event.data as WorkerResponse);
    handler?.(event);
  };
  return { client, wire, delivered };
}

const withContent = (w: Wire) => w.tiles.filter((t) => 'content' in t).map((t) => `${t.tx},${t.ty}`);
const references = (w: Wire) => w.tiles.filter((t) => !('content' in t)).map((t) => `${t.tx},${t.ty}`);

function frameOf(outcome: CompositeOutcome) {
  if (outcome.status !== 'frame') throw new Error(`expected a frame, got ${JSON.stringify(outcome)}`);
  const { pixels } = outcome.frame;
  if (!pixels) throw new Error('expected a frame with pixels');
  return { ...outcome.frame, pixels };
}

const translate = (revision: number, tiles: (AnonymousTile | UploadTile)[], dx = 2, dy = -1): CompositeInput => ({
  revision,
  grid,
  spec: { mode: 'translate', dx, dy, tiles },
});

const source = image(11);
const other = image(23);

describe('tile identity through the render worker (loopback)', () => {
  it('sends content once, then references that resolve to the same arrays, and the GPU reports reuse', async () => {
    const gpu = residentGpu();
    const lb = createLoopback({ composite: gpu.options });
    const { client, wire } = await readyClient(lb);
    const tiles = idTiles(source, 1, 'src');

    const first = client.composite(translate(1, tiles));
    await lb.settle();
    const f1 = frameOf(await first.done);
    expect(f1.pixels).toEqual(translateClone(source, 2, -1).pixels);
    expect(f1.stats).toEqual({
      tilesWithContent: 6,
      tilesReferenced: 0,
      gpu: { uploaded: 6, reused: 0, evicted: 0 },
      canvas: null,
      tileStore: { budgetBytes: DEFAULT_STORE_BYTES, bytes: IMAGE_BYTES, entries: 6, evictions: 0 },
    });
    expect(references(wire[0])).toEqual([]);

    const second = client.composite(translate(2, tiles, -1, 1));
    await lb.settle();
    const f2 = frameOf(await second.done);
    expect(f2.pixels).toEqual(translateClone(source, -1, 1).pixels);
    expect(f2.stats).toEqual({
      tilesWithContent: 0,
      tilesReferenced: 6,
      gpu: { uploaded: 0, reused: 6, evicted: 0 },
      canvas: null,
      tileStore: { budgetBytes: DEFAULT_STORE_BYTES, bytes: IMAGE_BYTES, entries: 6, evictions: 0 },
    });
    // On the wire: references only, nothing transferred.
    expect(withContent(wire[1])).toEqual([]);
    expect(wire[1].transfer).toEqual([]);
    // In the worker: the very same arrays reached the compositor.
    expect(gpu.runs[1].arrays.length).toBe(6);
    gpu.runs[1].arrays.forEach((a, i) => expect(a).toBe(gpu.runs[0].arrays[i]));
    expect(client.tileStats()).toEqual({ uploads: 6, references: 6, resends: 0, trackedIds: 6 });
    expect(lb.tileStoreStats()).toEqual({ entries: 6, bytes: IMAGE_BYTES, evictions: 0 });
  });

  it('a version bump sends the new content and never renders the old; going back re-sends the old', async () => {
    const gpu = residentGpu();
    const lb = createLoopback({ composite: gpu.options });
    const { client, wire } = await readyClient(lb);
    const v1 = idTiles(source, 1, 'src');
    const edited = idTiles(other, 2, 'src');
    const bumped = v1.map((t) => (t.tx === 1 && t.ty === 0 ? edited.find((e) => e.tx === 1 && e.ty === 0)! : t));

    client.composite(translate(1, v1));
    await lb.settle();
    const run = client.composite(translate(2, bumped, 0, 0));
    await lb.settle();
    const f2 = frameOf(await run.done);
    expect(f2.pixels).toEqual(mixed(source, other, ['1,0']).pixels);
    expect(withContent(wire[1])).toEqual(['1,0']);
    expect(f2.stats).toEqual({
      tilesWithContent: 1,
      tilesReferenced: 5,
      gpu: { uploaded: 1, reused: 5, evicted: 0 },
      canvas: null,
      tileStore: { budgetBytes: DEFAULT_STORE_BYTES, bytes: IMAGE_BYTES, entries: 6, evictions: 0 },
    });
    // The bump went out with content first time: no refusal, no resend.
    expect(f2.resent).toBe(false);

    // Back to version 1 (an undo), with one tile now plain: both go with content.
    const back = v1.map((t) => (t.tx === 0 && t.ty === 1 ? { tx: 0, ty: 1, content: t.content } : t));
    const undo = client.composite(translate(3, back, 0, 0));
    await lb.settle();
    const f3 = frameOf(await undo.done);
    expect(f3.pixels).toEqual(source.pixels);
    expect(withContent(wire[2]).sort()).toEqual(['0,1', '1,0']);
    expect(f3.stats).toEqual({
      tilesWithContent: 2,
      tilesReferenced: 4,
      gpu: { uploaded: 2, reused: 4, evicted: 0 },
      canvas: null,
      // The plain tile left its id's earlier upload in the store.
      tileStore: { budgetBytes: DEFAULT_STORE_BYTES, bytes: IMAGE_BYTES, entries: 6, evictions: 0 },
    });
    expect(client.tileStats().resends).toBe(0);
  });

  it('an evicted tile is refused unknown-tile and the client resends it once with content, at the same revision', async () => {
    const gpu = residentGpu();
    const budget = IMAGE_BYTES + 40;
    const lb = createLoopback({ composite: { ...gpu.options, tileStoreBytes: budget } });
    const { client, wire, delivered } = await readyClient(lb);
    const a = idTiles(source, 1, 'a');

    client.composite(translate(1, a));
    await lb.settle();
    // A second image's uploads push the first one's tiles out.
    client.composite(translate(2, idTiles(other, 1, 'b')));
    await lb.settle();
    expect(lb.tileStoreStats().bytes).toBeLessThanOrEqual(budget);
    expect(lb.tileStoreStats().evictions).toBeGreaterThan(0);

    delivered.length = 0;
    const run = client.composite(translate(3, a, 1, 1));
    await lb.settle();
    const f = frameOf(await run.done);
    expect(f.pixels).toEqual(translateClone(source, 1, 1).pixels);
    expect(f.resent).toBe(true);
    expect(f.revision).toBe(3);
    expect(delivered.map((m) => m.type)).toEqual(['refused', 'accepted', 'frame']);
    const refusal = delivered[0];
    if (refusal.type !== 'refused') throw new Error('expected a refusal');
    expect(refusal.reason).toBe('unknown-tile');
    const named = refusal.unknownTiles.map((u) => `${u.tx},${u.ty}`).sort();
    expect(named.length).toBeGreaterThan(0);
    // First try: all references. The resend: content exactly for the named tiles, same revision, new operation.
    const [tryOne, resend] = wire.slice(2);
    expect(withContent(tryOne)).toEqual([]);
    expect(withContent(resend).sort()).toEqual(named);
    expect(resend.revision).toBe(3);
    expect(resend.operationId).not.toBe(run.operationId);
    expect(tryOne.operationId).toBe(run.operationId);
    expect(client.tileStats().resends).toBe(1);
    expect(lb.tileStoreStats().bytes).toBeLessThanOrEqual(budget);
    expect(client.stats()).toMatchObject({ outOfOrder: 0, unknownOperation: 0, pending: 0 });
  });

  it('a resend overtaken by a newer revision ends as stale, and the newer one still renders', async () => {
    const gpu = residentGpu();
    const lb = createLoopback({ composite: { ...gpu.options, tileStoreBytes: IMAGE_BYTES } });
    const { client } = await readyClient(lb);
    const a = idTiles(source, 1, 'a');
    client.composite(translate(1, a));
    await lb.settle();
    client.composite(translate(2, idTiles(other, 1, 'b')));
    await lb.settle();

    const older = client.composite(translate(3, a, 1, 0));
    const newer = client.composite(translate(4, a, 0, 1));
    await lb.settle();
    expect(await older.done).toEqual({ status: 'stale', revision: 3, newerRevision: 4 });
    const f = frameOf(await newer.done);
    expect(f.pixels).toEqual(translateClone(source, 0, 1).pixels);
    expect(f.resent).toBe(true);
    expect(client.tileStats().resends).toBe(1);
  });

  it('normal composition references tiles shared across layers and still equals the reference', async () => {
    const gpu = residentGpu();
    const lb = createLoopback({ composite: gpu.options });
    const { client, wire } = await readyClient(lb);
    const shared = idTiles(source, 1, 'shared');
    const top = idTiles(other, 1, 'top');
    const input = (revision: number): CompositeInput => ({
      revision,
      grid,
      spec: {
        mode: 'normal',
        layers: [
          { opacity: 1, tiles: shared },
          { opacity: 0.4, tiles: top },
          { opacity: 0.7, tiles: shared },
        ],
      },
    });
    const expected = compositeNormal(W, H, [
      { image: source, opacity: 1 },
      { image: other, opacity: 0.4 },
      { image: source, opacity: 0.7 },
    ]).pixels;

    const cold = client.composite(input(1));
    await lb.settle();
    const f1 = frameOf(await cold.done);
    expect(f1.pixels).toEqual(expected);
    // The third layer's tiles repeat the first layer's ids: references even on the first send.
    expect(withContent(wire[0]).length).toBe(12);
    expect(references(wire[0]).length).toBe(6);
    expect(f1.stats.gpu).toEqual({ uploaded: 12, reused: 0, evicted: 0 });

    const warm = client.composite(input(2));
    await lb.settle();
    const f2 = frameOf(await warm.done);
    expect(f2.pixels).toEqual(expected);
    expect(withContent(wire[1])).toEqual([]);
    expect(f2.stats).toEqual({
      tilesWithContent: 0,
      tilesReferenced: 18,
      gpu: { uploaded: 0, reused: 12, evicted: 0 },
      canvas: null,
      tileStore: { budgetBytes: DEFAULT_STORE_BYTES, ...lb.tileStoreStats() },
    });
    expect(lb.tileStoreStats().entries).toBe(12);
  });

  it('keeps the uploads of a composite refused for its operation ID (PEWORK-1170)', async () => {
    const posted: WorkerResponse[] = [];
    const worker = createRenderWorkerCore((m) => posted.push(m), { maxAcceptedOperations: 1 });
    const identity = { sessionId: 's1', documentId: 'd1', generation: 1 };
    const request = (revision: number) => ({
      ...identity,
      ...translate(revision, idTiles(source, 1, 'src')),
      type: 'composite',
      operationId: 'same',
      output: { pixels: true, present: false },
    });
    await worker.handle({ ...identity, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION });
    await worker.handle(request(1));
    const held = worker.tileStoreStats().entries;
    await worker.handle({ ...request(2), spec: { ...request(2).spec, tiles: idTiles(other, 1, 'other') } });
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'duplicate-operation' });
    // The client records an upload as soon as it posts it, refused or not.
    expect(worker.tileStoreStats().entries).toBe(held * 2);
  });

  it('leaves an exhausted worker to its owner: typed refusal, no restart of its own (PEWORK-1170)', async () => {
    const workers: Loopback[] = [];
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => {
        workers.push(createLoopback({ maxAcceptedOperations: 1 }));
        return workers[workers.length - 1];
      },
    });
    const started = client.start();
    await workers[0].settle();
    expect(await started).toBe(true);
    const pixels = () => ({ width: 1, height: 1, pixels: new Float32Array([0.25, 0.5, 0.75, 1]) });

    const accepted = client.execute({ kind: 'invert-rgb' }, pixels());
    const refused = client.execute({ kind: 'invert-rgb' }, pixels());
    await workers[0].settle();
    // The operation already accepted still completes.
    expect((await accepted.done).status).toBe('done');
    expect(await refused.done).toMatchObject({ status: 'error', code: 'operation-limit' });
    expect(workers).toHaveLength(1);
    expect(client.getGeneration()).toBe(1);

    const restarted = client.restart();
    await workers[1].settle();
    expect(await restarted).toBe(true);
    const again = client.execute({ kind: 'invert-rgb' }, pixels());
    await workers[1].settle();
    expect((await again.done).status).toBe('done');
    expect(client.getGeneration()).toBe(2);
  });

  it('renders identified tiles on the CPU path too, with no GPU counts', async () => {
    const lb = createLoopback();
    const { client } = await readyClient(lb);
    const tiles = idTiles(source, 1, 'src');
    client.composite(translate(1, tiles));
    await lb.settle();
    const run = client.composite(translate(2, tiles, 3, 2));
    await lb.settle();
    const f = frameOf(await run.done);
    expect(f.path).toBe('cpu');
    expect(f.pixels).toEqual(translateClone(source, 3, 2).pixels);
    expect(f.stats).toEqual({
      tilesWithContent: 0,
      tilesReferenced: 6,
      gpu: null,
      canvas: null,
      tileStore: { budgetBytes: DEFAULT_STORE_BYTES, bytes: IMAGE_BYTES, entries: 6, evictions: 0 },
    });
  });

  it.each([
    ['in reading order', ['0,0', '1,0']],
    ['in reverse order', ['1,0', '0,0']],
  ])(
    'one tile id at two positions (%s) survives eviction: the resend renders both from its own upload',
    async (_order, positions) => {
      const gpu = residentGpu();
      const lb = createLoopback({ composite: { ...gpu.options, tileStoreBytes: IMAGE_BYTES } });
      const { client, wire, delivered } = await readyClient(lb);
      // The same 3 x 3 array, under one id, at two full tiles.
      const dup = splitIntoTiles(other, TS).get('0,0') as Float32Array;
      const at = (key: string): UploadTile => {
        const [tx, ty] = key.split(',').map(Number);
        return { tx, ty, content: dup, tileId: 'dup', tileVersion: 1 };
      };
      const rest = idTiles(source, 1, 's').filter((t) => t.ty > 0 || t.tx > 1);
      const tiles = [...positions.map(at), ...rest];
      const expectedTiles = splitIntoTiles(source, TS);
      expectedTiles.set('0,0', dup);
      expectedTiles.set('1,0', dup);
      const expected = assembleTiles(grid, expectedTiles);
      const dupUses = (w: Wire) =>
        w.tiles
          .filter((t) => 'tileId' in t && t.tileId === 'dup')
          .map((t) => `${t.tx},${t.ty}:${'content' in t ? 'content' : 'reference'}`);

      const first = client.composite(translate(1, tiles, 1, 1));
      await lb.settle();
      expect(frameOf(await first.done).pixels).toEqual(translateClone(expected, 1, 1).pixels);
      // The first use in traversal carries the content; the second is a content-less reference.
      expect(dupUses(wire[0])).toEqual([`${positions[0]}:content`, `${positions[1]}:reference`]);

      // Another image's uploads evict everything, 'dup' included.
      client.composite(translate(2, idTiles(other, 1, 'b')));
      await lb.settle();
      delivered.length = 0;
      const run = client.composite(translate(3, tiles, -2, 1));
      await lb.settle();
      const f = frameOf(await run.done);
      expect(f.pixels).toEqual(translateClone(expected, -2, 1).pixels);
      expect(f.resent).toBe(true);
      expect(delivered.map((m) => m.type)).toEqual(['refused', 'accepted', 'frame']);
      const refusal = delivered[0];
      if (refusal.type !== 'refused') throw new Error('expected a refusal');
      expect(refusal.unknownTiles.filter((u) => u.tileId === 'dup')).toEqual([
        { tx: Number(positions[0][0]), ty: 0, tileId: 'dup', tileVersion: 1 },
      ]);
      const [tryOne, resend] = wire.slice(2);
      expect(dupUses(tryOne)).toEqual([`${positions[0]}:reference`, `${positions[1]}:reference`]);
      // The resend uploads 'dup' once; its second use stays a reference to that same upload.
      expect(dupUses(resend)).toEqual([`${positions[0]}:content`, `${positions[1]}:reference`]);
    }
  );
});

const SID = { sessionId: 's1', documentId: 'd1', generation: 1 };

/** The worker core alone, with every reply it posts. */
async function bareCore(tileStoreBytes?: number) {
  const gpu = residentGpu();
  const posted: WorkerResponse[] = [];
  const core = createRenderWorkerCore((m) => posted.push(m), { composite: { ...gpu.options, tileStoreBytes } });
  await core.handle({ ...SID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION });
  posted.length = 0;
  let n = 0;
  /** Sends one composite and waits for the worker to finish with it. */
  const sendSpec = async (revision: number, spec: unknown, g: CompositeGrid = grid) => {
    posted.length = 0;
    await core.handle({
      ...SID,
      type: 'composite',
      operationId: `c${++n}`,
      revision,
      grid: g,
      spec,
      output: { pixels: true, present: false },
    });
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((r) => {
        setTimeout(r, 0);
      });
    }
    return [...posted];
  };
  /** Sends a translation by (0, 0), whose frame is the source as listed. */
  const send = (revision: number, tiles: unknown[], g: CompositeGrid = grid) =>
    sendSpec(revision, { mode: 'translate', dx: 0, dy: 0, tiles }, g);
  return { core, gpu, send, sendSpec };
}

const plain = (img: PremulImage) => tilesOf(img).filter((t) => !(t.tx === 0 && t.ty === 0));
const tile00 = (img: PremulImage) => tilesOf(img).find((t) => t.tx === 0 && t.ty === 0)!.content as Float32Array;
const pixelsOf = (replies: WorkerResponse[]) => {
  const f = replies.find((m) => m.type === 'frame');
  if (!f || f.type !== 'frame') throw new Error(`expected a frame, got ${JSON.stringify(replies.map((m) => m.type))}`);
  return f.pixels;
};

describe('the worker tile store rules (core)', () => {
  it('refuses an unresolvable reference instead of accepting, renders nothing, and leaves the revision free', async () => {
    const { gpu, send } = await bareCore();
    const replies = await send(5, [...plain(source), { tx: 0, ty: 0, tileId: 'a', tileVersion: 1 }]);
    expect(replies).toEqual([
      {
        ...SID,
        type: 'refused',
        operationId: 'c1',
        revision: 5,
        reason: 'unknown-tile',
        tile: null,
        unknownTiles: [{ tx: 0, ty: 0, tileId: 'a', tileVersion: 1 }],
      },
    ]);
    expect(gpu.runs.length).toBe(0);
    // The same revision with content is accepted.
    const again = await send(5, [
      ...plain(source),
      { tx: 0, ty: 0, content: tile00(source), tileId: 'a', tileVersion: 1 },
    ]);
    expect(again.map((m) => m.type)).toEqual(['accepted', 'frame']);
    expect(pixelsOf(again)).toEqual(source.pixels);
  });

  it('never serves another version: not a newer one, and not the old one after a bump', async () => {
    const { send } = await bareCore();
    await send(1, [...plain(source), { tx: 0, ty: 0, content: tile00(source), tileId: 'a', tileVersion: 1 }]);
    const ahead = await send(2, [...plain(source), { tx: 0, ty: 0, tileId: 'a', tileVersion: 2 }]);
    expect(ahead.map((m) => m.type)).toEqual(['refused']);
    expect(ahead[0]).toMatchObject({ reason: 'unknown-tile', unknownTiles: [{ tileId: 'a', tileVersion: 2 }] });

    await send(2, [...plain(source), { tx: 0, ty: 0, content: tile00(other), tileId: 'a', tileVersion: 2 }]);
    const behind = await send(3, [...plain(source), { tx: 0, ty: 0, tileId: 'a', tileVersion: 1 }]);
    expect(behind[0]).toMatchObject({ reason: 'unknown-tile', unknownTiles: [{ tileId: 'a', tileVersion: 1 }] });
    const current = await send(3, [...plain(source), { tx: 0, ty: 0, tileId: 'a', tileVersion: 2 }]);
    expect(pixelsOf(current)).toEqual(mixed(source, other, ['0,0']).pixels);
  });

  it('names each unknown id once, and refuses a referenced tile that does not fit where it is used', async () => {
    const { send } = await bareCore();
    const twice = await send(1, [
      { tx: 0, ty: 0, tileId: 'z', tileVersion: 1 },
      { tx: 1, ty: 0, tileId: 'z', tileVersion: 1 },
      { tx: 0, ty: 1, tileId: 'y', tileVersion: 3 },
    ]);
    expect(twice[0]).toMatchObject({
      reason: 'unknown-tile',
      unknownTiles: [
        { tx: 0, ty: 0, tileId: 'z', tileVersion: 1 },
        { tx: 0, ty: 1, tileId: 'y', tileVersion: 3 },
      ],
    });
    // A 3 x 3 tile referenced at the 1-wide last column.
    const misfit = await send(1, [
      { tx: 0, ty: 0, content: tile00(source), tileId: 'm', tileVersion: 1 },
      { tx: 2, ty: 0, tileId: 'm', tileVersion: 1 },
    ]);
    expect(misfit).toEqual([expect.objectContaining({ type: 'error', code: 'invalid-request', operationId: 'c2' })]);
  });

  it('keeps the uploads of a composite it does not accept, as the client recorded them', async () => {
    const { send } = await bareCore();
    await send(10, tilesOf(source));
    const late = await send(3, [
      ...plain(source),
      { tx: 0, ty: 0, content: tile00(other), tileId: 'b', tileVersion: 1 },
    ]);
    expect(late).toEqual([expect.objectContaining({ type: 'error', code: 'revision-order' })]);
    const uses = await send(11, [...plain(source), { tx: 0, ty: 0, tileId: 'b', tileVersion: 1 }]);
    expect(pixelsOf(uses)).toEqual(mixed(source, other, ['0,0']).pixels);
  });

  it('a grid change clears the tile store; the revision order survives it', async () => {
    const { core, send } = await bareCore();
    await send(1, [...plain(source), { tx: 0, ty: 0, content: tile00(source), tileId: 'a', tileVersion: 1 }]);
    expect(core.tileStoreStats().entries).toBe(1);
    const wider = { width: W + 1, height: H, tileSize: TS };
    const moved = await send(2, [{ tx: 0, ty: 0, tileId: 'a', tileVersion: 1 }], wider);
    expect(moved[0]).toMatchObject({ reason: 'unknown-tile' });
    expect(core.tileStoreStats().entries).toBe(0);
    await send(5, [], wider);
    expect(await send(4, [], grid)).toEqual([expect.objectContaining({ code: 'revision-order' })]);
  });

  it('holds the tile store within its byte budget across many uploads', async () => {
    const budget = 2 * IMAGE_BYTES;
    const { core, send } = await bareCore(budget);
    for (let r = 1; r <= 12; r++) {
      await send(r, idTiles(image(r), 1, `img${r}`));
      expect(core.tileStoreStats().bytes).toBeLessThanOrEqual(budget);
    }
    expect(core.tileStoreStats().evictions).toBeGreaterThan(0);
    // The oldest image is gone: a reference to it is refused, never rendered from something else.
    const gone = await send(13, [{ tx: 0, ty: 0, tileId: 'img1:0,0', tileVersion: 1 }]);
    expect(gone[0]).toMatchObject({ reason: 'unknown-tile' });
  });

  it('resolves a reference listed before its upload in the same message, in one list and across layers', async () => {
    const { send, sendSpec } = await bareCore(IMAGE_BYTES);
    const dup = tile00(other);
    const rest = tilesOf(source).filter((t) => t.ty > 0 || t.tx > 1);
    await send(1, [{ tx: 0, ty: 0, content: dup, tileId: 'dup', tileVersion: 1 }, ...plain(source)]);
    // Evict 'dup'; the store cannot resolve it on its own any more.
    await send(2, idTiles(other, 1, 'b'));
    expect(await send(3, [{ tx: 0, ty: 0, tileId: 'dup', tileVersion: 1 }, ...plain(source)])).toEqual([
      expect.objectContaining({ reason: 'unknown-tile' }),
    ]);

    // One list: the reference at (1,0) comes first, the upload at (0,0) after it.
    const oneList = await send(3, [
      { tx: 1, ty: 0, tileId: 'dup', tileVersion: 1 },
      { tx: 0, ty: 0, content: dup, tileId: 'dup', tileVersion: 1 },
      ...rest,
    ]);
    expect(oneList.map((m) => m.type)).toEqual(['accepted', 'frame']);
    const both = splitIntoTiles(source, TS);
    both.set('0,0', dup);
    both.set('1,0', dup);
    expect(pixelsOf(oneList)).toEqual(assembleTiles(grid, both).pixels);

    // Across layers: the bottom layer references a new version that only the top layer uploads.
    const fresh = tile00(image(5));
    const emptyRest = tilesOf(source)
      .filter((t) => !(t.tx === 0 && t.ty === 0))
      .map((t) => ({ tx: t.tx, ty: t.ty, content: 'empty' }));
    const layered = await sendSpec(4, {
      mode: 'normal',
      layers: [
        { opacity: 1, tiles: [{ tx: 0, ty: 0, tileId: 'dup', tileVersion: 2 }, ...plain(source)] },
        { opacity: 0.5, tiles: [{ tx: 0, ty: 0, content: fresh, tileId: 'dup', tileVersion: 2 }, ...emptyRest] },
      ],
    });
    expect(layered.map((m) => m.type)).toEqual(['accepted', 'frame']);
    const bottom = splitIntoTiles(source, TS);
    bottom.set('0,0', fresh);
    const top = splitIntoTiles({ width: W, height: H, pixels: new Float32Array(W * H * 4) }, TS);
    top.set('0,0', fresh);
    expect(pixelsOf(layered)).toEqual(
      compositeNormal(W, H, [
        { image: assembleTiles(grid, bottom), opacity: 1 },
        { image: assembleTiles(grid, top), opacity: 0.5 },
      ]).pixels
    );
  });
});

function scripted() {
  const sent: { message: { type: string; operationId?: string; revision?: number; spec?: unknown } }[] = [];
  const worker: WorkerLike = {
    postMessage: (message) => sent.push({ message }),
    onmessage: null,
    onerror: null,
    terminate() {},
  };
  return { worker, sent, reply: (data: unknown) => worker.onmessage?.({ data }) };
}

async function scriptedReady(options: { maxTrackedTileIds?: number; tileStoreBytes?: number } = {}) {
  const s = scripted();
  const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => s.worker, ...options });
  const started = client.start();
  s.reply({ ...SID, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION });
  expect(await started).toBe(true);
  const composites = () =>
    s.sent.map((x) => x.message).filter((m) => m.type === 'composite') as unknown as {
      operationId: string;
      revision: number;
      grid: CompositeGrid;
      spec: { tiles: CompositeTile[] };
    }[];
  return { ...s, client, composites };
}

const unknownReply = (operationId: string, revision: number, tileId = 'src:0,0') => ({
  ...SID,
  type: 'refused',
  operationId,
  revision,
  reason: 'unknown-tile',
  tile: null,
  unknownTiles: [{ tx: 0, ty: 0, tileId, tileVersion: 1 }],
});

describe('render client tile identity choices (scripted worker)', () => {
  /** A client that has posted `tiles` once, as revision 1, with the reply not yet given. */
  async function afterFirstSend() {
    const s = await scriptedReady();
    const tiles = idTiles(source, 1, 'src');
    s.client.composite(translate(1, tiles));
    return { ...s, tiles };
  }

  it('a second unknown-tile ends as refused, naming the tiles', async () => {
    const { client, reply, composites, tiles } = await afterFirstSend();
    const run = client.composite(translate(2, tiles));
    reply(unknownReply(run.operationId, 2));
    const resend = composites().at(-1)!;
    expect(resend.operationId).not.toBe(run.operationId);
    expect(resend.revision).toBe(2);
    expect(resend.spec.tiles.filter((t) => 'content' in t).map((t) => `${t.tx},${t.ty}`)).toEqual(['0,0']);
    reply(unknownReply(resend.operationId, 2));
    expect(await run.done).toEqual({
      status: 'refused',
      reason: 'unknown-tile',
      tile: null,
      unknownTiles: [{ tx: 0, ty: 0, tileId: 'src:0,0', tileVersion: 1 }],
    });
    expect(composites().length).toBe(3);
  });

  it('a cancel before the refusal ends as cancelled and resends nothing', async () => {
    const { client, reply, composites, tiles } = await afterFirstSend();
    const run = client.composite(translate(2, tiles));
    client.cancel(run.operationId);
    reply(unknownReply(run.operationId, 2));
    expect(await run.done).toEqual({ status: 'cancelled' });
    expect(composites().length).toBe(2);
  });

  it('a cancel with the caller operation ID reaches the resend', async () => {
    const { client, reply, composites, sent, tiles } = await afterFirstSend();
    const run = client.composite(translate(2, tiles));
    reply(unknownReply(run.operationId, 2));
    const resend = composites().at(-1)!;
    client.cancel(run.operationId);
    expect(sent.at(-1)?.message).toMatchObject({ type: 'cancel', operationId: resend.operationId });
    reply({ ...SID, type: 'accepted', operationId: resend.operationId });
    reply({ ...SID, type: 'cancelled', operationId: resend.operationId });
    expect(await run.done).toEqual({ status: 'cancelled' });
  });

  it('drops an unknown-tile reply after accepted or for another revision', async () => {
    const { client, reply, tiles } = await afterFirstSend();
    const run = client.composite(translate(2, tiles));
    reply(unknownReply(run.operationId, 3));
    reply({ ...SID, type: 'accepted', operationId: run.operationId });
    reply(unknownReply(run.operationId, 2));
    expect(client.stats().outOfOrder).toBe(2);
    expect(client.tileStats().resends).toBe(0);
  });

  it('forgets what it sent when the worker is replaced, and when the grid changes', async () => {
    const { client, reply, composites, tiles } = await afterFirstSend();
    client.composite(translate(2, tiles));
    expect(composites()[1].spec.tiles.some((t) => 'content' in t)).toBe(false);
    const restarted = client.restart();
    reply({ ...SID, generation: 2, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION });
    expect(await restarted).toBe(true);
    expect(client.tileStats().trackedIds).toBe(0);
    client.composite(translate(1, tiles));
    expect(composites()[2].spec.tiles.every((t) => 'content' in t)).toBe(true);
    // Same ids on another grid: the worker has cleared its store, so content again.
    const bigger = { width: W + 3, height: H, tileSize: TS };
    const wide = idTiles(source, 1, 'src').filter((t) => t.tx < 2);
    client.composite({ revision: 2, grid: bigger, spec: { mode: 'translate', dx: 0, dy: 0, tiles: wide } });
    expect(composites()[3].spec.tiles.every((t) => 'content' in t)).toBe(true);
  });

  it('refuses caller tiles without content, and one id given different arrays, before sending', async () => {
    const { client, sent } = await scriptedReady();
    const count = sent.length;
    const [t0, t1] = idTiles(source, 1, 'src');
    const ref = { tx: t0.tx, ty: t0.ty, tileId: t0.tileId, tileVersion: 1 } as unknown as UploadTile;
    expect(() => client.composite(translate(1, [ref]))).toThrow(WorkerProtocolError);
    const sameIdOtherArray = { ...t1, tileId: t0.tileId, content: new Float32Array(t0.content) };
    expect(() =>
      client.composite({
        revision: 1,
        grid,
        spec: {
          mode: 'normal',
          layers: [
            { opacity: 1, tiles: [t0] },
            { opacity: 1, tiles: [{ ...sameIdOtherArray, tx: 0, ty: 0 }] },
          ],
        },
      })
    ).toThrow(/different content/);
    expect(() =>
      client.composite({
        revision: 1,
        grid,
        spec: {
          mode: 'normal',
          layers: [
            { opacity: 1, tiles: [t0] },
            { opacity: 1, tiles: [{ ...t0, tileVersion: 2 }] },
          ],
        },
      })
    ).toThrow(/two versions/);
    expect(sent.length).toBe(count);
  });

  it('a tile that is only ever referenced stays remembered under pressure; an untouched one is forgotten', async () => {
    const { client, composites } = await scriptedReady({ maxTrackedTileIds: 3 });
    const split = splitIntoTiles(source, TS);
    const tileAt = (tx: number, ty: number, tileId: string): UploadTile => ({
      tx,
      ty,
      content: split.get(`${tx},${ty}`) as Float32Array,
      tileId,
      tileVersion: 1,
    });
    const hasContent = (index: number, tileId: string) =>
      composites()[index].spec.tiles.some((t) => 'tileId' in t && t.tileId === tileId && 'content' in t);

    client.composite(translate(1, [tileAt(0, 0, 'hot'), tileAt(0, 1, 'cold')]));
    // Each render references 'hot' and uploads a new id, pushing the record past its cap.
    for (let r = 2; r <= 6; r++) client.composite(translate(r, [tileAt(0, 0, 'hot'), tileAt(1, 0, `new${r}`)]));
    for (let i = 1; i < 6; i++) expect(hasContent(i, 'hot'), `revision ${i + 1}`).toBe(false);
    expect(client.tileStats().trackedIds).toBe(3);

    client.composite(translate(7, [tileAt(0, 0, 'hot'), tileAt(0, 1, 'cold')]));
    expect(hasContent(6, 'hot')).toBe(false);
    expect(hasContent(6, 'cold')).toBe(true);
  });
});

describe('the tile store budget and a working set larger than it', () => {
  it('the client sends its budget with initialize, and refuses one out of range before starting', async () => {
    for (const tileStoreBytes of [MIN_TILE_STORE_BYTES - 1, MAX_TILE_STORE_BYTES + 1, 1.5e6 + 0.5]) {
      expect(() => new RenderClient({ sessionId: 's1', documentId: 'd1', tileStoreBytes })).toThrow(
        WorkerProtocolError
      );
    }
    const sized = await scriptedReady({ tileStoreBytes: 3 * MIN_TILE_STORE_BYTES });
    expect(sized.sent[0].message).toMatchObject({ type: 'initialize', tileStoreBytes: 3 * MIN_TILE_STORE_BYTES });
    const unsized = await scriptedReady();
    expect(unsized.sent[0].message.type).toBe('initialize');
    expect('tileStoreBytes' in unsized.sent[0].message).toBe(false);
  });

  it('the worker uses the budget initialize names, over its own default, and frames report it', async () => {
    const gpu = residentGpu();
    const lb = createLoopback({ composite: { ...gpu.options, tileStoreBytes: 40 } });
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => lb,
      tileStoreBytes: MIN_TILE_STORE_BYTES,
    });
    const started = client.start();
    await lb.settle();
    expect(await started).toBe(true);
    const run = client.composite(translate(1, idTiles(source, 1, 'src')));
    await lb.settle();
    const f = frameOf(await run.done);
    // With the core's own 40-byte budget nothing would be kept.
    expect(f.stats.tileStore).toEqual({
      budgetBytes: MIN_TILE_STORE_BYTES,
      bytes: IMAGE_BYTES,
      entries: 6,
      evictions: 0,
    });
  });

  it('an initialize with a budget out of range is not answered and leaves the worker uninitialized', async () => {
    const posted: WorkerResponse[] = [];
    const core = createRenderWorkerCore((m) => posted.push(m));
    await core.handle({ ...SID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION, tileStoreBytes: 1024 });
    expect(posted).toEqual([]);
    await core.handle({ ...SID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION });
    expect(posted.map((m) => m.type)).toEqual(['ready']);
  });

  it('tiles that alone exceed the budget: every frame renders after exactly one resend, within the budget', async () => {
    const gpu = residentGpu();
    const budget = Math.floor(IMAGE_BYTES / 2);
    const lb = createLoopback({ composite: { ...gpu.options, tileStoreBytes: budget } });
    const { client, wire } = await readyClient(lb);
    const tiles = idTiles(source, 1, 'src');
    const first = frameOf(
      await (async () => {
        const run = client.composite(translate(1, tiles));
        await lb.settle();
        return run.done;
      })()
    );
    expect(first.resent).toBe(false);
    expect(first.stats.tileStore.bytes).toBeLessThanOrEqual(budget);
    for (let revision = 2; revision <= 5; revision++) {
      const run = client.composite(translate(revision, tiles, revision - 3, 1));
      await lb.settle();
      const f = frameOf(await run.done);
      expect(f.pixels).toEqual(translateClone(source, revision - 3, 1).pixels);
      expect(f.revision).toBe(revision);
      expect(f.resent).toBe(true);
      expect(f.stats.tileStore.bytes).toBeLessThanOrEqual(budget);
      expect(lb.tileStoreStats().bytes).toBeLessThanOrEqual(budget);
    }
    // One try and one resend per warm frame, never more.
    expect(wire.map((w) => w.revision)).toEqual([1, 2, 2, 3, 3, 4, 4, 5, 5]);
    expect(client.tileStats().resends).toBe(4);
    expect(client.stats()).toMatchObject({ outOfOrder: 0, pending: 0 });
  });

  it('when a first try uploads tiles that evict its own references, the resend is refused and the composite ends', async () => {
    // Tile bytes: 0,0 and 1,0 144; 2,0 48; 0,1 and 1,1 96; 2,1 32 (560 in all). Budget 300.
    const gpu = residentGpu();
    const lb = createLoopback({ composite: { ...gpu.options, tileStoreBytes: 300 } });
    const { client, wire, delivered } = await readyClient(lb);
    const v1 = idTiles(source, 1, 'src');
    const at = (tiles: UploadTile[], key: string) => tiles.find((t) => `${t.tx},${t.ty}` === key)!;
    const bump = (tiles: UploadTile[], keys: string[], version: number) =>
      tiles.map((t) =>
        keys.includes(`${t.tx},${t.ty}`) ? { ...at(idTiles(other, version, 'src'), `${t.tx},${t.ty}`) } : t
      );
    // 1: everything uploaded; the store keeps 2,0 0,1 1,1 2,1.
    client.composite(translate(1, v1));
    await lb.settle();
    // 2: 0,0 and 1,0 at version 2; the store ends holding only them.
    const v2 = bump(v1, ['0,0', '1,0'], 2);
    client.composite(translate(2, v2));
    await lb.settle();
    expect(lb.tileStoreStats()).toMatchObject({ entries: 2, bytes: 288 });
    // 3: references to 0,0 and 1,0 (held) and 2,0 (not held), and new versions of the bottom row.
    // The first try resolves 0,0 and 1,0, is refused for 2,0, and its uploads then evict 0,0 and
    // 1,0. The resend sends 2,0 and references 0,0 and 1,0 again, which are gone now.
    const v3 = bump(v2, ['0,1', '1,1', '2,1'], 3);
    delivered.length = 0;
    const run = client.composite(translate(3, v3));
    await lb.settle();
    expect(await run.done).toEqual({
      status: 'refused',
      reason: 'unknown-tile',
      tile: null,
      unknownTiles: [
        { tx: 0, ty: 0, tileId: 'src:0,0', tileVersion: 2 },
        { tx: 1, ty: 0, tileId: 'src:1,0', tileVersion: 2 },
      ],
    });
    expect(delivered.map((m) => m.type)).toEqual(['refused', 'refused']);
    expect(wire.map((w) => w.revision)).toEqual([1, 2, 3, 3]);
    expect(lb.tileStoreStats().bytes).toBeLessThanOrEqual(300);
    // The revision was not consumed: the caller can send it again, here with content for all.
    const again = client.composite(
      translate(
        3,
        v3.map((t) => ({ ...t, tileId: `${t.tileId}!`, tileVersion: 1 }))
      )
    );
    await lb.settle();
    expect(frameOf(await again.done).revision).toBe(3);
  });
});
