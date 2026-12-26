/**
 * PEWORK-88 slice 4: composites in the render worker, over the cloning loopback (real
 * structured-clone transfers, deterministic delivery) and against scripted workers.
 */
import { describe, expect, it } from 'vitest';

import {
  assembleTiles,
  compositeNormal,
  compositeNormalTiled,
  premultiply,
  splitIntoTiles,
  tileKey,
  translateClone,
  translateCloneTiled,
  type PremulImage,
} from '../../backends/cpu/composite-reference';
import type { GpuCompositeRequest, GpuRunResult } from '../../backends/webgpu/composite-gpu';
import {
  type AnonymousTile,
  type WorkerResponse,
  WORKER_PROTOCOL_VERSION,
  WorkerProtocolError,
} from '../../contracts/worker-protocol';
import { createRenderWorkerCore, defaultSlicesPerBank } from '../render-worker-core';
import { type CompositeOutcome, RenderClient, type WorkerLike } from '../render-client';
import { createLoopback, type Loopback } from './loopback';

const W = 7;
const H = 5;
const TS = 3; // 3 x 2 tiles; the last column is 1 wide and the last row 2 high
const grid = { width: W, height: H, tileSize: TS };

function image(seed: number): PremulImage {
  const straight = new Float32Array(W * H * 4);
  let s = seed;
  for (let i = 0; i < straight.length; i++) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const r = s / 2147483648;
    straight[i] = i % 4 === 3 ? r : r * 3 - 0.5; // HDR and negative RGB, alpha in [0, 1)
  }
  return { width: W, height: H, pixels: premultiply(straight) };
}

function tilesOf(img: PremulImage, omit: string[] = [], tileSize = TS): AnonymousTile[] {
  const out: AnonymousTile[] = [];
  for (const [key, content] of splitIntoTiles(img, tileSize)) {
    if (omit.includes(key)) continue;
    const [tx, ty] = key.split(',').map(Number);
    out.push({ tx, ty, content });
  }
  return out;
}

const flush = () =>
  new Promise<void>((r) => {
    setTimeout(r, 0);
  });

type FakeDevice = GPUDevice & { destroyed: boolean };

function fakeDevice(): FakeDevice {
  let resolve!: (info: GPUDeviceLostInfo) => void;
  const device = {
    lost: new Promise<GPUDeviceLostInfo>((r) => {
      resolve = r;
    }),
    destroyed: false,
    destroy() {
      device.destroyed = true;
      resolve({ reason: 'destroyed', message: '' } as GPUDeviceLostInfo);
    },
  };
  return device as unknown as FakeDevice;
}

/**
 * A fake GPU: the provider hands out fake devices and the runner computes the CPU reference, so
 * frame contents can be checked, and a test can hold runs open.
 */
function fakeGpu(override?: () => Promise<GpuRunResult>) {
  const devices: FakeDevice[] = [];
  const holds: (() => void)[] = [];
  let holdNext = 0;
  const runs: { device: GPUDevice; grid: { width: number; height: number; tileSize: number } }[] = [];
  return {
    devices,
    runs,
    hold(n: number) {
      holdNext = n;
    },
    release() {
      holds.shift()?.();
    },
    options: {
      lossGraceMs: 1,
      provider: async () => {
        const d = fakeDevice();
        devices.push(d);
        return d;
      },
      runner: async (
        device: GPUDevice,
        g: { width: number; height: number; tileSize: number },
        request: GpuCompositeRequest
      ): Promise<GpuRunResult> => {
        runs.push({ device, grid: g });
        if (holdNext > 0) {
          holdNext--;
          await new Promise<void>((release) => {
            holds.push(release);
          });
        }
        if (override) return override();
        const result =
          request.mode === 'normal'
            ? compositeNormalTiled(g, request.layers)
            : translateCloneTiled(g, request.source, request.dx, request.dy);
        if (result.status === 'refused') return result;
        return { status: 'done', pixels: assembleTiles(g, result.tiles).pixels, banksUsed: 1, tilesUploaded: 1 };
      },
    },
  };
}

async function readyClient(lb: Loopback) {
  const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => lb });
  const started = client.start();
  await lb.settle();
  expect(await started).toBe(true);
  // Record every reply type the worker delivers, in order.
  const delivered: WorkerResponse[] = [];
  const handler = lb.onmessage;
  lb.onmessage = (event) => {
    delivered.push(event.data as WorkerResponse);
    handler?.(event);
  };
  return { client, delivered };
}

const source = image(11);
const translateInput = (revision: number, dx = 2, dy = -1, omit: string[] = []) => ({
  revision,
  grid,
  spec: { mode: 'translate' as const, dx, dy, tiles: tilesOf(source, omit) },
});

function frameOf(outcome: CompositeOutcome) {
  if (outcome.status !== 'frame') throw new Error(`expected a frame, got ${JSON.stringify(outcome)}`);
  const { pixels } = outcome.frame;
  if (!pixels) throw new Error('expected a frame with pixels');
  return { ...outcome.frame, pixels };
}

describe('composite in the render worker (loopback)', () => {
  it('renders on the CPU when the scope has no WebGPU, equal to the references, leaving caller tiles attached', async () => {
    expect((navigator as Navigator & { gpu?: unknown }).gpu).toBeUndefined();
    const lb = createLoopback();
    const { client } = await readyClient(lb);
    const input = translateInput(1, 2, -1);
    const before = input.spec.tiles.map((t) => Array.from(t.content as Float32Array));
    const run = client.composite(input);
    await lb.settle();
    const frame = frameOf(await run.done);
    expect(frame).toMatchObject({ revision: 1, path: 'cpu', deviceGeneration: 0, width: W, height: H });
    expect(frame.pixels instanceof Float32Array).toBe(true);
    expect(Array.from(frame.pixels)).toEqual(Array.from(translateClone(source, 2, -1).pixels));
    // The client transferred copies: the caller's tiles are attached and unchanged.
    expect(input.spec.tiles.map((t) => Array.from(t.content as Float32Array))).toEqual(before);

    const layers = [image(1), image(2), image(3)];
    const opacities = [1, 0.6, 0.35];
    const normal = client.composite({
      revision: 2,
      grid,
      spec: {
        mode: 'normal',
        layers: [
          ...layers.map((img, i) => ({ opacity: opacities[i], tiles: tilesOf(img) })),
          { opacity: 0, tiles: [] }, // hidden and nonresident: not needed
        ],
      },
    });
    await lb.settle();
    const expected = compositeNormal(
      W,
      H,
      layers.map((img, i) => ({ image: img, opacity: opacities[i] }))
    ).pixels;
    expect(Array.from(frameOf(await normal.done).pixels)).toEqual(Array.from(expected));
    expect(client.stats()).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
  });

  it('runs on the provided GPU device and names its generation', async () => {
    const gpu = fakeGpu();
    const lb = createLoopback({ composite: gpu.options });
    const { client } = await readyClient(lb);
    const run = client.composite(translateInput(1, -4, 3));
    await lb.settle();
    const frame = frameOf(await run.done);
    expect(frame).toMatchObject({ path: 'gpu', deviceGeneration: 1 });
    expect(Array.from(frame.pixels)).toEqual(Array.from(translateClone(source, -4, 3).pixels));
    expect(gpu.runs).toHaveLength(1);
    expect(gpu.runs[0].grid).toEqual(grid);
  });

  it('refuses a composite that needs a nonresident tile, listed or absent, and posts no frame', async () => {
    const lb = createLoopback();
    const { client, delivered } = await readyClient(lb);
    const absent = client.composite(translateInput(1, 0, 0, ['1,1']));
    await lb.settle();
    expect(await absent.done).toEqual({
      status: 'refused',
      reason: 'nonresident',
      tile: { tx: 1, ty: 1 },
      unknownTiles: [],
    });
    const tiles = tilesOf(source).map((t) =>
      tileKey(t.tx, t.ty) === '2,0' ? { ...t, content: 'nonresident' as const } : t
    );
    const listed = client.composite({ revision: 2, grid, spec: { mode: 'translate', dx: 0, dy: 0, tiles } });
    await lb.settle();
    expect(await listed.done).toEqual({
      status: 'refused',
      reason: 'nonresident',
      tile: { tx: 2, ty: 0 },
      unknownTiles: [],
    });
    // A translation that reads only resident tiles is not refused by an unread nonresident one.
    const shifted = client.composite(translateInput(3, -3, 0, ['0,0', '0,1']));
    await lb.settle();
    expect((await shifted.done).status).toBe('frame');
    expect(delivered.filter((m) => m.type === 'frame')).toHaveLength(1);
  });

  it('reports atlas-full and over-budget refusals from the GPU run as refused, never as frames', async () => {
    for (const reason of ['atlas-full', 'over-budget'] as const) {
      const gpu = fakeGpu(async () => ({ status: 'refused', reason }));
      const lb = createLoopback({ composite: gpu.options });
      const { client, delivered } = await readyClient(lb);
      const run = client.composite(translateInput(1));
      await lb.settle();
      expect(await run.done).toEqual({ status: 'refused', reason, tile: null, unknownTiles: [] });
      expect(delivered.map((m) => m.type)).toEqual(['accepted', 'refused']);
    }
  });

  it('supersedes a waiting composite with a newer one and publishes frames in revision order', async () => {
    const gpu = fakeGpu();
    gpu.hold(1);
    const lb = createLoopback({ composite: gpu.options });
    const { client, delivered } = await readyClient(lb);
    const settled: string[] = [];
    const track = (run: { done: Promise<CompositeOutcome> }) =>
      run.done.then((o) => {
        settled.push(
          `${o.status}:${o.status === 'frame' ? o.frame.revision : o.status === 'stale' ? `${o.revision}<${o.newerRevision}` : ''}`
        );
        return o;
      });
    const r1 = track(client.composite(translateInput(1, 1, 0)));
    const r2 = track(client.composite(translateInput(2, 2, 0)));
    const r3 = track(client.composite(translateInput(3, 3, 0)));
    await lb.settle();
    expect(settled).toEqual(['stale:2<3']); // r1 is held on the GPU, r2 was waiting
    gpu.release();
    await lb.settle();
    await Promise.all([r1, r2, r3]);
    expect(settled).toEqual(['stale:2<3', 'frame:1', 'frame:3']);
    expect(Array.from(frameOf(await r3).pixels)).toEqual(Array.from(translateClone(source, 3, 0).pixels));
    const frames = delivered.filter((m) => m.type === 'frame').map((m) => (m as { revision: number }).revision);
    expect(frames).toEqual([1, 3]);
    expect(gpu.runs).toHaveLength(2); // r2 never ran
  });

  it('refuses a non-increasing revision with revision-order and does not accept it', async () => {
    const lb = createLoopback();
    const { client, delivered } = await readyClient(lb);
    await settleRun(lb, client.composite(translateInput(5)));
    for (const revision of [5, 4]) {
      const outcome = await settleRun(lb, client.composite(translateInput(revision)));
      expect(outcome).toMatchObject({ status: 'error', code: 'revision-order' });
    }
    expect((await settleRun(lb, client.composite(translateInput(6)))).status).toBe('frame');
    expect(delivered.filter((m) => m.type === 'accepted')).toHaveLength(2);
  });

  it('cancel of a running composite wins: the worker posts cancelled and no frame', async () => {
    const gpu = fakeGpu();
    gpu.hold(1);
    const lb = createLoopback({ composite: gpu.options });
    const { client, delivered } = await readyClient(lb);
    const run = client.composite(translateInput(1));
    await lb.settle();
    expect(gpu.runs).toHaveLength(1); // running, held
    client.cancel(run.operationId);
    await lb.settle();
    gpu.release();
    await lb.settle();
    expect(await run.done).toEqual({ status: 'cancelled' });
    expect(delivered.map((m) => m.type)).toEqual(['accepted', 'cancelled']);
    // The worker is not wedged: the next revision publishes.
    expect((await settleRun(lb, client.composite(translateInput(2)))).status).toBe('frame');
  });

  it('cancel of a waiting composite answers cancelled at once, and the running one still publishes', async () => {
    const gpu = fakeGpu();
    gpu.hold(1);
    const lb = createLoopback({ composite: gpu.options });
    const { client } = await readyClient(lb);
    const r1 = client.composite(translateInput(1));
    const r2 = client.composite(translateInput(2));
    await lb.settle();
    client.cancel(r2.operationId);
    await lb.settle();
    expect(await r2.done).toEqual({ status: 'cancelled' });
    gpu.release();
    await lb.settle();
    expect((await r1.done).status).toBe('frame');
    expect(gpu.runs).toHaveLength(1);
  });

  it('a frame already on its way when cancel is called still ends as cancelled', async () => {
    const lb = createLoopback();
    const { client } = await readyClient(lb);
    const run = client.composite(translateInput(1));
    await lb.deliverToWorker();
    await flush();
    expect((lb.toClient as WorkerResponse[]).map((m) => m.type)).toContain('frame');
    client.cancel(run.operationId);
    await lb.settle();
    expect(await run.done).toEqual({ status: 'cancelled' });
  });

  it('a restart ends a pending composite as restarted', async () => {
    const gpu = fakeGpu();
    gpu.hold(1);
    const workers: Loopback[] = [];
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => {
        const lb = createLoopback({ composite: gpu.options });
        workers.push(lb);
        return lb;
      },
    });
    const first = client.start();
    await workers[0].settle();
    await first;
    const run = client.composite(translateInput(1));
    await workers[0].settle();
    const second = client.restart();
    expect(await run.done).toEqual({ status: 'restarted' });
    await workers[1].settle();
    expect(await second).toBe(true);
  });
});

async function settleRun(lb: Loopback, run: { done: Promise<CompositeOutcome> }) {
  await lb.settle();
  return run.done;
}

describe('composite rules in the worker core', () => {
  const ID = { sessionId: 's1', documentId: 'd1', generation: 1 };
  const init = { ...ID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION };
  const composite = (operationId: string, revision: number, g = grid) => ({
    ...ID,
    type: 'composite',
    operationId,
    revision,
    grid: g,
    output: { pixels: true, present: false },
    spec: {
      mode: 'translate',
      dx: 0,
      dy: 0,
      tiles: tilesOf(
        { width: g.width, height: g.height, pixels: new Float32Array(g.width * g.height * 4) },
        [],
        g.tileSize
      ),
    },
  });

  function core(gpu = fakeGpu(), maxQueued?: number) {
    const posted: WorkerResponse[] = [];
    const c = createRenderWorkerCore((m) => posted.push(m), { composite: gpu.options, maxQueued });
    return { posted, handle: c.handle, gpu };
  }

  it('shares the generation limit and duplicate IDs across execute and composite requests', async () => {
    const posted: WorkerResponse[] = [];
    const worker = createRenderWorkerCore((m) => posted.push(m), {
      maxAcceptedOperations: 2,
      composite: fakeGpu().options,
    });
    const execute = (operationId: string) => ({
      ...ID,
      type: 'execute',
      operationId,
      algorithmVersion: 1,
      operation: { kind: 'invert-rgb' },
      input: { width: 1, height: 1, pixels: new Float32Array(4) },
    });
    await worker.handle(init);
    await worker.handle(execute('tile'));
    await worker.handle(composite('tile', 1));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'duplicate-operation' });
    await worker.handle(composite('frame', 1));
    expect(posted.some((m) => m.type === 'accepted' && m.operationId === 'frame')).toBe(true);
    await worker.handle(execute('frame'));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'duplicate-operation' });
    await worker.handle(composite('overflow', 2));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'operation-limit' });
  });

  it('finishes the composite in flight when the generation is exhausted (PEWORK-1170)', async () => {
    const posted: WorkerResponse[] = [];
    const gpu = fakeGpu();
    const worker = createRenderWorkerCore((m) => posted.push(m), { maxAcceptedOperations: 1, composite: gpu.options });
    await worker.handle(init);
    gpu.hold(1);
    await worker.handle(composite('live', 1));
    await flush();
    await worker.handle(composite('over', 2));
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'operation-limit', operationId: 'over' });
    gpu.release();
    await flush();
    expect(posted.filter((m) => m.type === 'frame').map((m) => m.operationId)).toEqual(['live']);
  });

  it('dispose destroys the session device and posts nothing for the render in flight', async () => {
    const { posted, handle, gpu } = core();
    gpu.hold(1);
    await handle(init);
    await handle(composite('a', 1));
    await flush();
    expect(gpu.devices).toHaveLength(1);
    await handle({ ...ID, type: 'dispose' });
    expect(gpu.devices[0].destroyed).toBe(true);
    gpu.release();
    await flush();
    await flush();
    expect(posted.map((m) => m.type)).toEqual(['ready', 'accepted', 'disposed']);
    expect(gpu.devices).toHaveLength(1); // no device requested after dispose
  });

  it('a new grid replaces the session and destroys the previous device', async () => {
    const { posted, handle, gpu } = core();
    await handle(init);
    await handle(composite('a', 1));
    await flush();
    await handle(composite('b', 2, { width: 4, height: 4, tileSize: 2 }));
    await flush();
    expect(gpu.devices).toHaveLength(2);
    expect(gpu.devices[0].destroyed).toBe(true);
    expect(gpu.devices[1].destroyed).toBe(false);
    const frames = posted.filter((m) => m.type === 'frame');
    expect(frames.map((f) => [f.revision, f.width, f.deviceGeneration])).toEqual([
      [1, W, 1],
      [2, 4, 1],
    ]);
  });

  it('a GPU failure that is not a device loss is reported as an internal error', async () => {
    const { posted, handle } = core(
      fakeGpu(async () => {
        throw new Error('WebGPU validation error: bad bind group');
      })
    );
    await handle(init);
    await handle(composite('a', 1));
    for (let i = 0; i < 20 && posted.length < 3; i++) await flush();
    expect(posted.at(-1)).toMatchObject({ type: 'error', operationId: 'a', code: 'internal', message: /validation/ });
  });

  it('release of a running composite posts nothing for it', async () => {
    const { posted, handle, gpu } = core();
    gpu.hold(1);
    await handle(init);
    await handle(composite('a', 1));
    await flush();
    await handle({ ...ID, type: 'release', operationId: 'a' });
    gpu.release();
    await flush();
    await flush();
    expect(posted.map((m) => m.type)).toEqual(['ready', 'accepted']);
  });

  it('counts a running composite against the queue bound, and refuses a reused operation ID', async () => {
    const { posted, handle, gpu } = core(fakeGpu(), 1);
    gpu.hold(1);
    await handle(init);
    await handle(composite('a', 1));
    await handle(composite('b', 2));
    expect(posted.at(-1)).toMatchObject({ type: 'error', operationId: 'b', code: 'queue-full' });
    gpu.release();
    await flush();
    await flush();
    await handle(composite('a', 3));
    expect(posted.at(-1)).toMatchObject({ type: 'error', operationId: 'a', code: 'duplicate-operation' });
  });

  it('refuses a composite before initialize, naming its operation', async () => {
    const { posted, handle } = core();
    await handle(composite('a', 1));
    expect(posted).toEqual([expect.objectContaining({ type: 'error', code: 'not-initialized', operationId: 'a' })]);
  });

  it('answers a malformed composite with invalid-request once initialized', async () => {
    const { posted, handle } = core();
    await handle(init);
    await handle({ ...composite('a', 1), revision: -1 });
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'invalid-request', operationId: null });
  });

  it('sizes default banks so MAX_BANKS of them share the budget', () => {
    expect(defaultSlicesPerBank({ width: 1, height: 1, tileSize: 64 }, 'rgba32float', 64 * 2 ** 20)).toBe(256);
    expect(defaultSlicesPerBank({ width: 1, height: 1, tileSize: 256 }, 'rgba32float', 64 * 2 ** 20)).toBe(16);
    expect(defaultSlicesPerBank({ width: 1, height: 1, tileSize: 1024 }, 'rgba32float', 64 * 2 ** 20)).toBe(1);
    expect(defaultSlicesPerBank({ width: 1, height: 1, tileSize: 1024 }, 'rgba16float', 1)).toBe(1);
  });
});

/** A worker double the test scripts reply by reply, to check what the client accepts. */
function scripted() {
  const sent: { message: unknown; transfer: Transferable[] }[] = [];
  const worker: WorkerLike = {
    postMessage: (message, transfer) => sent.push({ message, transfer }),
    onmessage: null,
    onerror: null,
    terminate() {},
  };
  return { worker, sent, reply: (data: unknown) => worker.onmessage?.({ data }) };
}

const SID = { sessionId: 's1', documentId: 'd1', generation: 1 };

async function scriptedReady() {
  const s = scripted();
  const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => s.worker });
  const started = client.start();
  s.reply({ ...SID, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION });
  expect(await started).toBe(true);
  return { ...s, client };
}

const frameReply = (operationId: string, extra: Record<string, unknown> = {}) => ({
  ...SID,
  type: 'frame',
  operationId,
  revision: 1,
  path: 'gpu',
  deviceGeneration: 1,
  width: W,
  height: H,
  pixels: new Float32Array(W * H * 4).fill(0.5),
  presented: false,
  stats: {
    tilesWithContent: 6,
    tilesReferenced: 0,
    gpu: null,
    canvas: null,
    tileStore: { budgetBytes: 1 << 20, bytes: 0, entries: 0, evictions: 0 },
  },
  ...extra,
});

describe('render client composite checks', () => {
  it('validates before sending and transfers copies of the caller tiles', async () => {
    const { client, sent } = await scriptedReady();
    const count = sent.length;
    expect(() => client.composite({ ...translateInput(1), revision: 1.5 })).toThrow(WorkerProtocolError);
    expect(sent.length).toBe(count);
    const input = translateInput(1);
    client.composite(input);
    const { message, transfer } = sent.at(-1) as {
      message: { spec: { tiles: AnonymousTile[] } };
      transfer: ArrayBuffer[];
    };
    const callerBuffers = input.spec.tiles.map((t) => (t.content as Float32Array).buffer);
    const sentBuffers = message.spec.tiles.map((t) => (t.content as Float32Array).buffer);
    expect(transfer).toEqual(sentBuffers);
    for (const b of sentBuffers) expect(callerBuffers).not.toContain(b);
  });

  it('fails a composite on a client that is not ready', async () => {
    const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => scripted().worker });
    expect(await client.composite(translateInput(1)).done).toMatchObject({ status: 'failed' });
  });

  it('drops a frame before accepted, progress and results for a composite, and a frame for an execute', async () => {
    const { client, reply } = await scriptedReady();
    const { operationId, done } = client.composite(translateInput(1));
    reply(frameReply(operationId));
    expect(client.stats().outOfOrder).toBe(1);
    reply({ ...SID, type: 'accepted', operationId });
    reply({ ...SID, type: 'progress', operationId, completedRows: 1, totalRows: H });
    reply({
      ...SID,
      type: 'result',
      operationId,
      algorithmVersion: 1,
      output: { width: 1, height: 1, pixels: new Float32Array(4) },
    });
    expect(client.stats().outOfOrder).toBe(3);
    reply(frameReply(operationId));
    expect((await done).status).toBe('frame');

    const exec = client.execute({ kind: 'invert-rgb' }, { width: 1, height: 1, pixels: new Float32Array(4) });
    reply({ ...SID, type: 'accepted', operationId: exec.operationId });
    reply(frameReply(exec.operationId));
    expect(client.stats().outOfOrder).toBe(4);
  });

  it('refuses a frame of another revision, another size or with a non-finite sample', async () => {
    const { client, reply } = await scriptedReady();
    const bad = [
      { revision: 2 },
      { width: W - 1, pixels: new Float32Array((W - 1) * H * 4) },
      { pixels: new Float32Array(W * H * 4).fill(Number.NaN) },
    ];
    for (const extra of bad) {
      const { operationId, done } = client.composite(translateInput(1));
      reply({ ...SID, type: 'accepted', operationId });
      reply(frameReply(operationId, extra));
      expect(await done).toMatchObject({ status: 'error', code: 'bad-result' });
    }
  });

  it('a stale or refused reply after cancel still ends as cancelled', async () => {
    const { client, reply } = await scriptedReady();
    for (const extra of [
      { type: 'stale', newerRevision: 2 },
      { type: 'refused', reason: 'atlas-full', tile: null, unknownTiles: [] },
    ]) {
      const { operationId, done } = client.composite(translateInput(1));
      reply({ ...SID, type: 'accepted', operationId });
      client.cancel(operationId);
      reply({ ...SID, operationId, revision: 1, ...extra });
      expect(await done).toEqual({ status: 'cancelled' });
    }
  });

  it('a ready from an older protocol version fails the start', async () => {
    const s = scripted();
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => s.worker,
      startTimeoutMs: 600_000,
    });
    const started = client.start();
    s.reply({ ...SID, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION - 1 });
    expect(await started).toBe(false);
    expect(client.getState()).toBe('failed');
  });
});
