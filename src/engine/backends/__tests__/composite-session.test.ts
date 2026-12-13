import { describe, expect, it } from 'vitest';

import { splitIntoTiles, tileKey, translateClone } from '../cpu/composite-reference';
import type { GpuCompositeRequest, GpuRunResult } from '../webgpu/composite-gpu';
import type { CachedRunOptions } from '../webgpu/composite-cache';
import { CompositeSession, type Frame } from '../webgpu/composite-session';

const grid = { width: 4, height: 2, tileSize: 2 };
const source = { width: 4, height: 2, pixels: Float32Array.from({ length: 32 }, (_, i) => (i % 4 === 3 ? 1 : i / 32)) };
const tiles = splitIntoTiles(source, 2);
const request: GpuCompositeRequest = {
  mode: 'translate',
  source: (tx, ty) => tiles.get(tileKey(tx, ty)) as Float32Array,
  dx: 1,
  dy: 0,
};

type FakeDevice = GPUDevice & { loseNow(): void; destroyed: boolean };

function fakeDevice(): FakeDevice {
  let resolve!: (info: GPUDeviceLostInfo) => void;
  const lost = new Promise<GPUDeviceLostInfo>((r) => {
    resolve = r;
  });
  const device = {
    lost,
    destroyed: false,
    destroy() {
      device.destroyed = true;
      resolve({ reason: 'destroyed', message: '' } as GPUDeviceLostInfo);
    },
    loseNow() {
      resolve({ reason: 'unknown', message: 'lost' } as GPUDeviceLostInfo);
    },
  };
  return device as unknown as FakeDevice;
}

/** Runner that returns a recognisable result per device and lets a test hold runs open. */
function harness() {
  const devices: FakeDevice[] = [];
  const holds: { release: () => void; device: FakeDevice }[] = [];
  let holdNext = 0;
  const runner = async (device: GPUDevice): Promise<GpuRunResult> => {
    if (holdNext > 0) {
      holdNext--;
      await new Promise<void>((release) => {
        holds.push({ release, device: device as FakeDevice });
      });
    }
    await Promise.resolve();
    const pixels = new Float32Array(32).fill(devices.indexOf(device as FakeDevice) + 1);
    return { status: 'done', pixels, banksUsed: 1, tilesUploaded: 4 };
  };
  return {
    devices,
    holds,
    hold(n: number) {
      holdNext = n;
    },
    provider: async () => {
      const d = fakeDevice();
      devices.push(d);
      return d;
    },
    runner,
  };
}

const flush = () =>
  new Promise<void>((r) => {
    setTimeout(r, 0);
  });

describe('CompositeSession publication order', () => {
  it('publishes in revision order and drops an older render that finishes last', async () => {
    const h = harness();
    const frames: Frame[] = [];
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner: h.runner },
      (f) => frames.push(f)
    );
    h.hold(1);
    const older = session.render(1, request);
    await flush();
    const newer = await session.render(2, request);
    expect(newer.status).toBe('published');
    h.holds[0].release();
    expect(await older).toEqual({ status: 'stale', revision: 1, latestPublished: 2 });
    expect(frames.map((f) => f.revision)).toEqual([2]);
    expect(session.stats.staleDropped).toBe(1);
  });

  it('refuses non-increasing or non-integer revisions', async () => {
    const h = harness();
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner: h.runner },
      () => {}
    );
    await session.render(5, request);
    await expect(session.render(5, request)).rejects.toThrow(/greater than 5/);
    await expect(session.render(4, request)).rejects.toThrow();
    await expect(session.render(6.5, request)).rejects.toThrow();
  });

  it('returns refusals without publishing', async () => {
    const h = harness();
    const frames: Frame[] = [];
    const runner = async (): Promise<GpuRunResult> => ({ status: 'refused', reason: 'atlas-full' });
    const session = new CompositeSession(h.provider, grid, { format: 'rgba16float', slicesPerBank: 4, runner }, (f) =>
      frames.push(f)
    );
    expect(await session.render(1, request)).toEqual({ status: 'refused', reason: 'atlas-full' });
    expect(frames).toEqual([]);
    expect(session.latestPublished).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe('CompositeSession device loss', () => {
  it('discards a result from a device lost mid-run and re-renders on a new device', async () => {
    const h = harness();
    const frames: Frame[] = [];
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner: h.runner },
      (f) => frames.push(f)
    );
    h.hold(1);
    const pending = session.render(1, request);
    await flush();
    h.devices[0].loseNow();
    await flush();
    h.holds[0].release();
    const out = await pending;
    expect(out.status).toBe('published');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ revision: 1, path: 'gpu', generation: 2 });
    expect(frames[0].pixels[0]).toBe(2); // produced by the second device
    expect(session.stats).toMatchObject({ devicesLost: 1, lostResultsDiscarded: 1, deviceRequests: 2 });
  });

  it('a runner that throws because the device was lost is retried, other errors propagate', async () => {
    const h = harness();
    let calls = 0;
    const runner = async (device: GPUDevice): Promise<GpuRunResult> => {
      calls++;
      if (calls === 1) {
        (device as FakeDevice).loseNow();
        await flush();
        throw new Error('mapAsync failed: device lost');
      }
      return h.runner(device);
    };
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner },
      () => {}
    );
    expect((await session.render(1, request)).status).toBe('published');

    const failing = new CompositeSession(
      h.provider,
      grid,
      {
        format: 'rgba16float',
        slicesPerBank: 4,
        lossGraceMs: 5,
        runner: async () => {
          throw new Error('WebGPU validation error: x');
        },
      },
      () => {}
    );
    await expect(failing.render(1, request)).rejects.toThrow(/validation/);
  });

  it('a runner error that arrives before device.lost resolves is still treated as a loss', async () => {
    const h = harness();
    let calls = 0;
    const runner = async (device: GPUDevice): Promise<GpuRunResult> => {
      calls++;
      if (calls === 1) {
        setTimeout(() => (device as FakeDevice).loseNow(), 5); // loss reported after the error
        throw new Error('mapAsync failed');
      }
      return h.runner(device);
    };
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner },
      () => {}
    );
    const out = await session.render(1, request);
    expect(out.status).toBe('published');
    expect(session.stats).toMatchObject({ devicesLost: 1, lostResultsDiscarded: 1 });
  });

  it('after the recreation budget is spent, renders run on the CPU reference', async () => {
    const h = harness();
    const frames: Frame[] = [];
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner: h.runner, maxDeviceRecreations: 1 },
      (f) => frames.push(f)
    );
    await session.render(1, request);
    h.devices[0].loseNow();
    await flush();
    await session.render(2, request);
    h.devices[1].loseNow();
    await flush();
    await session.render(3, request);
    expect(frames.map((f) => [f.revision, f.path])).toEqual([
      [1, 'gpu'],
      [2, 'gpu'],
      [3, 'cpu'],
    ]);
    expect(Array.from(frames[2].pixels)).toEqual(Array.from(translateClone(source, 1, 0).pixels));
    expect(h.devices).toHaveLength(2);
  });

  it('a provider with no device falls back to the CPU and still applies refusal rules', async () => {
    const frames: Frame[] = [];
    const session = new CompositeSession(
      async () => null,
      grid,
      { format: 'rgba16float', slicesPerBank: 4 },
      (f) => frames.push(f)
    );
    expect((await session.render(1, request)).status).toBe('published');
    expect(frames[0].path).toBe('cpu');
    const refused = await session.render(2, { mode: 'translate', source: () => 'nonresident', dx: 0, dy: 0 });
    expect(refused).toEqual({ status: 'refused', reason: 'nonresident', tile: { tx: 0, ty: 0 } });
  });

  it('a render in flight during dispose rejects without requesting another device', async () => {
    const h = harness();
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner: h.runner },
      () => {}
    );
    h.hold(1);
    const pending = session.render(1, request);
    await flush();
    session.dispose();
    h.holds[0].release();
    await expect(pending).rejects.toThrow(/disposed/);
    expect(h.devices).toHaveLength(1);
  });

  it('dispose destroys the device and is not counted as a loss', async () => {
    const h = harness();
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner: h.runner },
      () => {}
    );
    await session.render(1, request);
    session.dispose();
    await flush();
    expect(h.devices[0].destroyed).toBe(true);
    expect(session.stats.devicesLost).toBe(0);
    await expect(session.render(2, request)).rejects.toThrow(/disposed/);
  });
});

describe('CompositeSession render options (slice 7)', () => {
  it('passes per-render options to the runner on every attempt and reports whether it presented', async () => {
    const h = harness();
    const seen: { device: GPUDevice; options: CachedRunOptions }[] = [];
    const present = { format: 'bgra8unorm' as GPUTextureFormat, acquire: () => null };
    const runner = async (device: GPUDevice, _g: unknown, _r: unknown, options: CachedRunOptions) => {
      seen.push({ device, options });
      if (seen.length === 1) {
        (device as FakeDevice).loseNow();
        await flush();
        throw new Error('mapAsync failed: device lost');
      }
      return { ...(await h.runner(device)), presented: true };
    };
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner },
      () => {}
    );
    const out = await session.render(1, request, { readback: false, present });
    expect(out).toMatchObject({ status: 'published', frame: { generation: 2, presented: true } });
    // The retry after the loss asks the same target again, now with the new device.
    expect(seen.map((s) => [s.device, s.options.readback, s.options.present])).toEqual([
      [h.devices[0], false, present],
      [h.devices[1], false, present],
    ]);
    expect(seen[1].options).toMatchObject({ format: 'rgba16float', slicesPerBank: 4 });

    const plain = await session.render(2, request);
    expect(plain).toMatchObject({ status: 'published', frame: { presented: true } });
    expect(seen[2].options.readback).toBeUndefined();
    expect(seen[2].options.present).toBeUndefined();
  });

  it('a runner that does not report presenting gives frames that were not presented', async () => {
    const h = harness();
    const session = new CompositeSession(
      h.provider,
      grid,
      { format: 'rgba16float', slicesPerBank: 4, runner: h.runner },
      () => {}
    );
    expect(await session.render(1, request)).toMatchObject({ frame: { presented: false } });
  });
});
