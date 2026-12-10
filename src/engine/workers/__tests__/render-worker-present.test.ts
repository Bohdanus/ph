/**
 * PEWORK-88 slice 7: presenting composites to the worker's canvas, over the cloning loopback,
 * with a fake GPU whose runner calls the present target the way the compositor does.
 */
import { describe, expect, it } from 'vitest';

import {
  assembleTiles,
  premultiply,
  splitIntoTiles,
  translateClone,
  translateCloneTiled,
  type PremulImage,
} from '../../backends/cpu/composite-reference';
import { encodeForDisplay } from '../../backends/cpu/display-encode';
import type { CachedRunOptions } from '../../backends/webgpu/composite-cache';
import type { GpuCompositeRequest, GpuRunResult } from '../../backends/webgpu/composite-gpu';
import {
  type AnonymousTile,
  type CompositeOutput,
  type WorkerResponse,
  WORKER_PROTOCOL_VERSION,
  WorkerProtocolError,
} from '../../contracts/worker-protocol';
import { createRenderWorkerCore, type RenderWorkerCoreOptions } from '../render-worker-core';
import { type CompositeOutcome, RenderClient } from '../render-client';
import { fakeCanvas } from './fake-canvas';
import { createLoopback, type Loopback } from './loopback';

const W = 7;
const H = 5;
const TS = 3;
const grid = { width: W, height: H, tileSize: TS };

function image(seed: number, width = W, height = H): PremulImage {
  const straight = new Float32Array(width * height * 4);
  let s = seed;
  for (let i = 0; i < straight.length; i++) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const r = s / 2147483648;
    straight[i] = i % 4 === 3 ? r : r * 3 - 0.5;
  }
  return { width, height, pixels: premultiply(straight) };
}

function tilesOf(img: PremulImage, tileSize = TS): AnonymousTile[] {
  return [...splitIntoTiles(img, tileSize)].map(([key, content]) => {
    const [tx, ty] = key.split(',').map(Number);
    return { tx, ty, content };
  });
}

const source = image(11);
const PRESENT: CompositeOutput = { pixels: false, present: true };
const BOTH: CompositeOutput = { pixels: true, present: true };

/** Translates by `dx = revision`, so each presented revision is recognisable. */
const input = (revision: number, output?: CompositeOutput, g = grid, img = source) => ({
  revision,
  grid: g,
  spec: { mode: 'translate' as const, dx: revision, dy: 0, tiles: tilesOf(img, g.tileSize) },
  output,
});

const flush = () =>
  new Promise<void>((r) => {
    setTimeout(r, 0);
  });

async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await flush();
  expect(condition()).toBe(true);
}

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
 * Fake GPU. Its runner composes with the CPU reference, then acts at the present point like the
 * compositor: asks the target for the canvas texture and, if given one, presents. A test can hold
 * a run just before or just after the present point, or lose the device at the Nth present.
 */
function presentingGpu() {
  const devices: FakeDevice[] = [];
  const presents: { device: GPUDevice; dx: number; pixels: Float32Array }[] = [];
  const runs: { readback: boolean | undefined; present: boolean }[] = [];
  const before: (() => void)[] = [];
  const after: (() => void)[] = [];
  const plan = { holdBefore: 0, holdAfter: 0, loseAtPresent: 0 };
  let acquired = 0;
  const runner = async (
    device: GPUDevice,
    g: { width: number; height: number; tileSize: number },
    request: GpuCompositeRequest,
    options: CachedRunOptions
  ): Promise<GpuRunResult & { presented: boolean }> => {
    runs.push({ readback: options.readback, present: options.present !== undefined });
    if (request.mode !== 'translate') throw new Error('translate only');
    const result = translateCloneTiled(g, request.source, request.dx, request.dy);
    if (result.status === 'refused') return result as never;
    const pixels = assembleTiles(g, result.tiles).pixels;
    if (plan.holdBefore > 0) {
      plan.holdBefore--;
      await new Promise<void>((release) => {
        before.push(release);
      });
    }
    let presented = false;
    if (options.present) {
      const texture = options.present.acquire(device, g.width, g.height);
      if (texture) {
        acquired++;
        if (acquired === plan.loseAtPresent) {
          (device as FakeDevice).destroy();
          throw new Error('mapAsync: the device is lost');
        }
        presents.push({ device, dx: request.dx, pixels });
        presented = true;
      }
    }
    if (plan.holdAfter > 0) {
      plan.holdAfter--;
      await new Promise<void>((release) => {
        after.push(release);
      });
    }
    return {
      status: 'done',
      pixels: options.readback === false ? new Float32Array(0) : pixels,
      banksUsed: 1,
      tilesUploaded: 1,
      presented,
    };
  };
  return {
    devices,
    presents,
    runs,
    plan,
    before,
    after,
    options: {
      lossGraceMs: 1,
      canvasFormat: 'bgra8unorm',
      provider: async () => {
        const d = fakeDevice();
        devices.push(d);
        return d;
      },
      runner,
    } satisfies RenderWorkerCoreOptions['composite'],
  };
}

async function readyClient(lb: Loopback) {
  const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => lb });
  const started = client.start();
  await lb.settle();
  expect(await started).toBe(true);
  return client;
}

async function withCanvas(options: RenderWorkerCoreOptions = {}, supports?: { webgpu?: boolean; twoD?: boolean }) {
  const lb = createLoopback(options);
  const client = await readyClient(lb);
  const canvas = fakeCanvas(supports);
  const attached = client.attachCanvas(canvas.asOffscreen());
  await lb.settle();
  expect(await attached).toBe(true);
  return { lb, client, ...canvas };
}

function frameOf(outcome: CompositeOutcome) {
  if (outcome.status !== 'frame') throw new Error(`expected a frame, got ${JSON.stringify(outcome)}`);
  return outcome.frame;
}

describe('presenting GPU frames', () => {
  it('presents on the rendering device with no readback, and sends pixels back only when asked', async () => {
    const gpu = presentingGpu();
    const { lb, client, canvas, log } = await withCanvas({ composite: gpu.options });

    const r1 = client.composite(input(1, PRESENT));
    await lb.settle();
    const f1 = frameOf(await r1.done);
    expect(f1).toMatchObject({ revision: 1, path: 'gpu', presented: true, pixels: null, afterCancel: false });
    expect(f1.stats.canvas).toEqual({ context: 'webgpu', presents: 1, configurations: 1 });
    expect(gpu.runs[0]).toEqual({ readback: false, present: true });
    expect(log.configures).toEqual([{ device: gpu.devices[0], format: 'bgra8unorm', alphaMode: 'premultiplied' }]);
    expect([canvas.width, canvas.height]).toEqual([W, H]);
    expect(gpu.presents.map((p) => p.dx)).toEqual([1]);

    const r2 = client.composite(input(2, BOTH));
    await lb.settle();
    const f2 = frameOf(await r2.done);
    expect(f2.presented).toBe(true);
    expect(f2.pixels).toEqual(translateClone(source, 2, 0).pixels);
    expect(gpu.runs[1]).toEqual({ readback: true, present: true });

    // The default output: pixels only, and the canvas keeps the last present.
    const r3 = client.composite(input(3));
    await lb.settle();
    const f3 = frameOf(await r3.done);
    expect(f3.presented).toBe(false);
    expect(f3.pixels).toEqual(translateClone(source, 3, 0).pixels);
    expect(f3.stats.canvas).toEqual({ context: 'webgpu', presents: 2, configurations: 1 });
    expect(gpu.runs[2]).toEqual({ readback: true, present: false });
    expect(gpu.presents.map((p) => p.dx)).toEqual([1, 2]);
  });

  it('cancel before the present point wins: nothing reaches the canvas and the composite ends cancelled', async () => {
    const gpu = presentingGpu();
    const { lb, client, log } = await withCanvas({ composite: gpu.options });
    gpu.plan.holdBefore = 1;
    const run = client.composite(input(1, BOTH));
    await lb.settle();
    await until(() => gpu.before.length === 1);
    client.cancel(run.operationId);
    await lb.deliverToWorker();
    gpu.before[0]();
    await lb.settle();
    expect(await run.done).toEqual({ status: 'cancelled' });
    expect(gpu.presents).toEqual([]);
    expect(log.textures).toEqual([]);

    // The next composite presents normally.
    const next = client.composite(input(2, PRESENT));
    await lb.settle();
    expect(frameOf(await next.done).stats.canvas?.presents).toBe(1);
    expect(gpu.presents.map((p) => p.dx)).toEqual([2]);
  });

  it('a cancel after the present point cannot take it back: the frame is reported, its pixels withheld', async () => {
    const gpu = presentingGpu();
    const { lb, client } = await withCanvas({ composite: gpu.options });
    gpu.plan.holdAfter = 1;
    const run = client.composite(input(1, BOTH));
    await lb.settle();
    await until(() => gpu.after.length === 1);
    client.cancel(run.operationId);
    await lb.deliverToWorker();
    gpu.after[0]();
    await lb.settle();
    const frame = frameOf(await run.done);
    expect(frame).toMatchObject({ revision: 1, presented: true, afterCancel: true, pixels: null });
    expect(gpu.presents.map((p) => p.dx)).toEqual([1]);
  });

  it('newer wins: superseded composites never present, and presents reach the canvas in revision order', async () => {
    const gpu = presentingGpu();
    const { lb, client } = await withCanvas({ composite: gpu.options });
    gpu.plan.holdBefore = 1;
    const r1 = client.composite(input(1, PRESENT));
    await lb.settle();
    await until(() => gpu.before.length === 1);
    const r2 = client.composite(input(2, PRESENT));
    const r3 = client.composite(input(3, PRESENT));
    await lb.deliverToWorker();
    gpu.before[0]();
    await lb.settle();
    expect(frameOf(await r1.done).presented).toBe(true);
    expect(await r2.done).toEqual({ status: 'stale', revision: 2, newerRevision: 3 });
    const f3 = frameOf(await r3.done);
    expect(f3.presented).toBe(true);
    expect(f3.stats.canvas?.presents).toBe(2);
    expect(gpu.presents.map((p) => p.dx)).toEqual([1, 3]);
  });

  it('a device lost at the present is retried on a new device, the canvas configured for it', async () => {
    const gpu = presentingGpu();
    const { lb, client, log } = await withCanvas({ composite: gpu.options });
    gpu.plan.loseAtPresent = 1;
    const r1 = client.composite(input(1, BOTH));
    await lb.settle();
    const f1 = frameOf(await r1.done);
    expect(f1).toMatchObject({ revision: 1, deviceGeneration: 2, presented: true });
    expect(f1.pixels).toEqual(translateClone(source, 1, 0).pixels);
    expect(gpu.devices).toHaveLength(2);
    expect(log.configures.map((c) => c.device)).toEqual([gpu.devices[0], gpu.devices[1]]);
    // The texture of the lost attempt came from the lost device; the present from the new one.
    expect(log.textures.map((t) => t.device)).toEqual([gpu.devices[0], gpu.devices[1]]);
    expect(gpu.presents.map((p) => [p.device, p.dx])).toEqual([[gpu.devices[1], 1]]);

    // The next present is on the new device without configuring again.
    const r2 = client.composite(input(2, PRESENT));
    await lb.settle();
    expect(frameOf(await r2.done).stats.canvas).toEqual({ context: 'webgpu', presents: 3, configurations: 2 });
    expect(log.textures.at(-1)?.device).toBe(gpu.devices[1]);
  });

  it('a grid change resizes the canvas and configures it for the new session device', async () => {
    const gpu = presentingGpu();
    const { lb, client, canvas, log } = await withCanvas({ composite: gpu.options });
    const r1 = client.composite(input(1, PRESENT));
    await lb.settle();
    frameOf(await r1.done);
    const wide = { width: 9, height: 4, tileSize: 4 };
    const r2 = client.composite(input(2, PRESENT, wide, image(5, 9, 4)));
    await lb.settle();
    expect(frameOf(await r2.done).presented).toBe(true);
    expect([canvas.width, canvas.height]).toEqual([9, 4]);
    expect(log.configures.map((c) => c.device)).toEqual([gpu.devices[0], gpu.devices[1]]);
    expect(log.textures.at(-1)).toEqual({ device: gpu.devices[1], width: 9, height: 4 });
  });

  it('a canvas without a WebGPU context refuses GPU presents `present-unavailable`, never a frame', async () => {
    const gpu = presentingGpu();
    const { lb, client } = await withCanvas({ composite: gpu.options }, { webgpu: false });
    const run = client.composite(input(1, BOTH));
    await lb.settle();
    expect(await run.done).toMatchObject({ status: 'refused', reason: 'present-unavailable' });
    expect(gpu.presents).toEqual([]);
  });

  it('dispose unconfigures the canvas and presents nothing for the render in flight', async () => {
    const gpu = presentingGpu();
    const posted: WorkerResponse[] = [];
    const core = createRenderWorkerCore((m) => posted.push(m), { composite: gpu.options });
    const SID = { sessionId: 's1', documentId: 'd1', generation: 1 };
    const { canvas, log } = fakeCanvas();
    await core.handle({ ...SID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION });
    await core.handle({ ...SID, type: 'attach-canvas', requestId: 'a1', canvas });
    const composite = (revision: number) =>
      core.handle({ ...SID, type: 'composite', operationId: `c${revision}`, ...input(revision, PRESENT) });
    await composite(1);
    await until(() => posted.some((m) => m.type === 'frame'));
    gpu.plan.holdBefore = 1;
    await composite(2);
    await until(() => gpu.before.length === 1);
    await core.handle({ ...SID, type: 'dispose' });
    gpu.before[0]();
    for (let i = 0; i < 5; i++) await flush();
    expect(log.unconfigures).toBe(1);
    expect(gpu.presents.map((p) => p.dx)).toEqual([1]);
    expect(posted.map((m) => m.type)).toEqual([
      'ready',
      'canvas-attached',
      'accepted',
      'frame',
      'accepted',
      'disposed',
    ]);
  });
});

describe('presenting CPU frames', () => {
  it('puts the frame on a 2D canvas with the display policy', async () => {
    const { lb, client, canvas, log } = await withCanvas();
    const run = client.composite(input(1, PRESENT));
    await lb.settle();
    const frame = frameOf(await run.done);
    expect(frame).toMatchObject({ path: 'cpu', presented: true, pixels: null });
    expect(frame.stats.canvas).toEqual({ context: '2d', presents: 1, configurations: 0 });
    expect(log.puts).toHaveLength(1);
    expect(Array.from(log.puts[0].data)).toEqual(Array.from(encodeForDisplay(translateClone(source, 1, 0).pixels)));
    expect([canvas.width, canvas.height]).toEqual([W, H]);
  });

  it('a cancel read before the render returns wins on the CPU path too', async () => {
    const { lb, client, log } = await withCanvas();
    const run = client.composite(input(1, BOTH));
    client.cancel(run.operationId);
    await lb.settle();
    expect(await run.done).toEqual({ status: 'cancelled' });
    expect(log.puts).toEqual([]);
  });
});

describe('present rules', () => {
  it('a present needs a canvas: the client throws before sending, and the worker refuses a raw one', async () => {
    const lb = createLoopback();
    const client = await readyClient(lb);
    expect(() => client.composite(input(1, PRESENT))).toThrow(/no canvas/);
    expect(() => client.composite(input(1, { pixels: false, present: false }))).toThrow(WorkerProtocolError);
    expect(lb.toWorker).toEqual([]);

    const posted: WorkerResponse[] = [];
    const core = createRenderWorkerCore((m) => posted.push(m));
    const SID = { sessionId: 's1', documentId: 'd1', generation: 1 };
    await core.handle({ ...SID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION });
    await core.handle({
      ...SID,
      type: 'composite',
      operationId: 'c1',
      revision: 1,
      grid,
      spec: input(1).spec,
      output: PRESENT,
    });
    expect(posted.at(-1)).toMatchObject({ type: 'error', operationId: 'c1', code: 'invalid-request' });
  });

  it('one canvas per worker; a restart loses it and a new one can be attached', async () => {
    let lb = createLoopback();
    const client = new RenderClient({
      sessionId: 's1',
      documentId: 'd1',
      createWorker: () => {
        lb = createLoopback();
        return lb;
      },
    });
    const started = client.start();
    await lb.settle();
    expect(await started).toBe(true);
    const first = client.attachCanvas(fakeCanvas().asOffscreen());
    await lb.settle();
    expect(await first).toBe(true);
    expect(() => client.attachCanvas(fakeCanvas().asOffscreen())).toThrow(/already attached/);

    const restarted = client.restart();
    await lb.settle();
    expect(await restarted).toBe(true);
    expect(() => client.composite(input(1, PRESENT))).toThrow(/no canvas/);
    const again = client.attachCanvas(fakeCanvas().asOffscreen());
    await lb.settle();
    expect(await again).toBe(true);
    const run = client.composite(input(1, PRESENT));
    await lb.settle();
    expect(frameOf(await run.done).presented).toBe(true);
  });

  it('the worker refuses a second canvas, and the client reports it as not attached', async () => {
    const posted: WorkerResponse[] = [];
    const core = createRenderWorkerCore((m) => posted.push(m));
    const SID = { sessionId: 's1', documentId: 'd1', generation: 1 };
    await core.handle({ ...SID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION });
    await core.handle({ ...SID, type: 'attach-canvas', requestId: 'a1', canvas: fakeCanvas().canvas });
    await core.handle({ ...SID, type: 'attach-canvas', requestId: 'a2', canvas: fakeCanvas().canvas });
    expect(posted.slice(1)).toEqual([
      { ...SID, type: 'canvas-attached', requestId: 'a1' },
      expect.objectContaining({ type: 'error', operationId: 'a2', code: 'invalid-request' }),
    ]);
    await core.handle({ ...SID, type: 'attach-canvas', requestId: 'a3', canvas: { width: 1, height: 1 } });
    expect(posted.at(-1)).toMatchObject({ type: 'error', code: 'invalid-request', message: /OffscreenCanvas/ });

    // The client side: an error answering its attach resolves it false.
    const lb = createLoopback();
    const client = await readyClient(lb);
    const attached = client.attachCanvas(fakeCanvas().asOffscreen());
    lb.toWorker.length = 0; // the worker never sees it; answer as a refusing worker would
    const sent = 'canvas-1-1';
    lb.onmessage?.({
      data: { ...SID, type: 'error', operationId: sent, code: 'invalid-request', message: 'no' },
    });
    expect(await attached).toBe(false);
  });
});
