import { describe, expect, it } from 'vitest';

import { acquireDevice, deviceProviderFor } from '../device.ts';
import { pipelineNeedsForTier } from '../tier-table.ts';
import { CI_LIKE_ADAPTER, FakeGpu } from './fake-gpu.ts';

const asGpu = (gpu: FakeGpu) => gpu as unknown as GPU;

describe('the fake WebGPU models what the card found', () => {
  it('consumes an adapter on its first requestDevice and rejects the second', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const adapter = await gpu.requestAdapter();
    expect(adapter).not.toBeNull();
    await adapter?.requestDevice();
    await expect(adapter?.requestDevice()).rejects.toThrow('adapter is consumed');
  });

  it('gives a device only the defaults unless requiredLimits asks for more', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const adapter = await gpu.requestAdapter();
    expect(adapter?.limits.maxComputeWorkgroupStorageSize).toBe(32768);
    const plain = await adapter?.requestDevice();
    expect(plain?.limits.maxComputeWorkgroupStorageSize).toBe(16384);
    const asked = await (
      await gpu.requestAdapter()
    )?.requestDevice({
      requiredLimits: { maxComputeWorkgroupStorageSize: 32768 },
    });
    expect(asked?.limits.maxComputeWorkgroupStorageSize).toBe(32768);
  });

  it('rejects a request above what the adapter offers, with an OperationError like the real adapter', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const adapter = await gpu.requestAdapter();
    await expect(
      adapter?.requestDevice({ requiredLimits: { maxComputeWorkgroupStorageSize: 65536 } })
    ).rejects.toMatchObject({ name: 'OperationError' });
    expect(adapter?.overLimitRejections).toBe(1);
  });

  it('accepts a request exactly at the offer, and one above it is rejected (boundary)', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const exact = await (
      await gpu.requestAdapter()
    )?.requestDevice({ requiredLimits: { maxTextureDimension2D: 16384 } });
    expect(exact?.limits.maxTextureDimension2D).toBe(16384);
    const above = await gpu.requestAdapter();
    await expect(above?.requestDevice({ requiredLimits: { maxTextureDimension2D: 16385 } })).rejects.toMatchObject({
      name: 'OperationError',
    });
  });
});

describe('acquireDevice against an adapter that rejects over-limit requests', () => {
  // CI_LIKE_ADAPTER offers maxTextureDimension2D 16384 against a default of 8192.
  it('lowers a need above the offer, succeeds, and records the need, the value asked and the offer', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const result = await acquireDevice(asGpu(gpu), { needs: { maxTextureDimension2D: 20000 } });
    expect(result.status).toBe('ok');
    expect(gpu.adapters[0].overLimitRejections).toBe(0);
    expect(gpu.adapters[0].lastDescriptor).toEqual({ requiredLimits: { maxTextureDimension2D: 16384 } });
    expect(result.record.requestedLimits).toEqual({ maxTextureDimension2D: 16384 });
    expect(result.record.loweredRequests).toEqual([
      { name: 'maxTextureDimension2D', needed: 20000, asked: 16384, adapterLimit: 16384 },
    ]);
    expect(result.record.unmetNeeds).toEqual([{ name: 'maxTextureDimension2D', needed: 20000, offered: 16384 }]);
    expect(result.record.grantedLimits?.maxTextureDimension2D).toBe(16384);
    expect(result.record.limitMismatches).toEqual([]);
  });

  it('would have failed without the lowering: the same need passed straight through is rejected', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const adapter = await gpu.requestAdapter();
    await expect(adapter?.requestDevice({ requiredLimits: { maxTextureDimension2D: 20000 } })).rejects.toMatchObject({
      name: 'OperationError',
    });
  });

  it('asks for nothing, and says so, when the offer is no better than the default', async () => {
    const gpu = new FakeGpu({ ...CI_LIKE_ADAPTER, limits: {} });
    const result = await acquireDevice(asGpu(gpu), { needs: { maxTextureDimension2D: 20000 } });
    expect(result.status).toBe('ok');
    expect(gpu.adapters[0].lastDescriptor).toEqual({});
    expect(result.record.requestedLimits).toEqual({});
    expect(result.record.loweredRequests).toEqual([
      { name: 'maxTextureDimension2D', needed: 20000, asked: null, adapterLimit: 8192 },
    ]);
  });

  it('records no lowering for a need the adapter meets, and none for one the defaults cover', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const result = await acquireDevice(asGpu(gpu), {
      needs: { maxTextureDimension2D: 16384, maxBufferSize: 268435456, maxComputeWorkgroupStorageSize: 32768 },
    });
    expect(result.status).toBe('ok');
    expect(result.record.loweredRequests).toEqual([]);
    expect(gpu.adapters[0].overLimitRejections).toBe(0);
  });

  it('lowers several needs at once and lists them in LIMIT_NAMES order', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const result = await acquireDevice(asGpu(gpu), {
      needs: { maxBufferSize: 8589934592, maxTextureDimension2D: 32768, maxComputeWorkgroupStorageSize: 65536 },
    });
    expect(result.status).toBe('ok');
    expect(result.record.loweredRequests).toEqual([
      { name: 'maxTextureDimension2D', needed: 32768, asked: 16384, adapterLimit: 16384 },
      { name: 'maxBufferSize', needed: 8589934592, asked: 4294967296, adapterLimit: 4294967296 },
      { name: 'maxComputeWorkgroupStorageSize', needed: 65536, asked: 32768, adapterLimit: 32768 },
    ]);
    for (const lowered of result.record.loweredRequests) {
      expect(lowered.asked === null || lowered.asked <= lowered.adapterLimit).toBe(true);
    }
  });

  it('never asks the adapter for more than it offers, whatever the needs (seeded sweep)', async () => {
    let seed = 12345;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const names = Object.keys(CI_LIKE_ADAPTER.limits ?? {});
    for (let i = 0; i < 100; i++) {
      const gpu = new FakeGpu(CI_LIKE_ADAPTER);
      const needs: Record<string, number> = {};
      for (const name of [...names, 'maxStorageBuffersPerShaderStage', 'maxTextureArrayLayers']) {
        if (next() < 0.7) needs[name] = Math.floor(next() * 2 ** 33);
      }
      const result = await acquireDevice(asGpu(gpu), { needs });
      expect(result.status, JSON.stringify(needs)).toBe('ok');
      expect(gpu.adapters[0].overLimitRejections, JSON.stringify(needs)).toBe(0);
    }
  });
});

describe('acquireDevice', () => {
  it('requests the limits the needs ask for and records the request and the grant', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const result = await acquireDevice(asGpu(gpu), {
      needs: { maxComputeWorkgroupStorageSize: 32768, maxBufferSize: 536870912 },
    });
    expect(result.status).toBe('ok');
    expect(gpu.adapters[0].lastDescriptor).toEqual({
      requiredLimits: { maxBufferSize: 536870912, maxComputeWorkgroupStorageSize: 32768 },
    });
    expect(result.record.requestedLimits).toEqual({ maxBufferSize: 536870912, maxComputeWorkgroupStorageSize: 32768 });
    expect(result.record.adapterLimits?.maxComputeWorkgroupStorageSize).toBe(32768);
    expect(result.record.adapterLimits?.maxBufferSize).toBe(4294967296);
    expect(result.record.grantedLimits?.maxComputeWorkgroupStorageSize).toBe(32768);
    expect(result.record.grantedLimits?.maxBufferSize).toBe(536870912);
    expect(result.record.grantedLimits?.maxTextureDimension2D).toBe(8192);
    expect(result.record.unmetNeeds).toEqual([]);
    expect(result.record.limitMismatches).toEqual([]);
  });

  it('shows the difference between offered and granted: the device has the default for what was not asked', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const result = await acquireDevice(asGpu(gpu), { needs: {} });
    expect(result.record.adapterLimits?.maxComputeWorkgroupStorageSize).toBe(32768);
    expect(result.record.grantedLimits?.maxComputeWorkgroupStorageSize).toBe(16384);
    expect(result.record.requestedLimits).toEqual({});
    expect(gpu.adapters[0].lastDescriptor).toEqual({});
  });

  it('acquires the tier atlas needs from the CI-like adapter', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const result = await acquireDevice(asGpu(gpu), { needs: pipelineNeedsForTier('desktop') });
    // maxBufferSize 268435456 is the WebGPU default, so only the storage binding needs a request.
    expect(result.record.requestedLimits).toEqual({ maxStorageBufferBindingSize: 268435456 });
    expect(gpu.adapters[0].lastDescriptor).toEqual({ requiredLimits: { maxStorageBufferBindingSize: 268435456 } });
  });

  it('keeps an unmet need visible and still acquires with the clamped request', async () => {
    const gpu = new FakeGpu({ ...CI_LIKE_ADAPTER, limits: { maxBufferSize: 402653184 } });
    const result = await acquireDevice(asGpu(gpu), { needs: { maxBufferSize: 536870912 } });
    expect(result.status).toBe('ok');
    expect(result.record.unmetNeeds).toEqual([{ name: 'maxBufferSize', needed: 536870912, offered: 402653184 }]);
    expect(result.record.requestedLimits).toEqual({ maxBufferSize: 402653184 });
    expect(result.record.grantedLimits?.maxBufferSize).toBe(402653184);
  });

  it('records a grant below the request as a mismatch', async () => {
    const gpu = new FakeGpu({ ...CI_LIKE_ADAPTER, grantInstead: { maxBufferSize: 300000000 } });
    const result = await acquireDevice(asGpu(gpu), { needs: { maxBufferSize: 536870912 } });
    expect(result.status).toBe('ok');
    expect(result.record.limitMismatches).toEqual([
      { name: 'maxBufferSize', requested: 536870912, granted: 300000000 },
    ]);
  });

  it('requests only the features the adapter lists, and records the rest as unavailable', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const result = await acquireDevice(asGpu(gpu), {
      requiredFeatures: ['shader-f16', 'subgroups', 'timestamp-query', 'subgroups'],
    });
    expect(result.status).toBe('ok');
    expect(result.record.requestedFeatures).toEqual(['subgroups', 'timestamp-query']);
    expect(result.record.unavailableFeatures).toEqual(['shader-f16']);
    expect(result.record.grantedFeatures).toEqual(['subgroups', 'timestamp-query']);
    expect(gpu.adapters[0].lastDescriptor?.requiredFeatures).toEqual(['subgroups', 'timestamp-query']);
  });

  it('passes adapter options through to requestAdapter', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    await acquireDevice(asGpu(gpu), { adapterOptions: { powerPreference: 'high-performance' } });
    expect(gpu.requestAdapterCalls).toEqual([{ powerPreference: 'high-performance' }]);
  });

  describe('recovery after a device is lost', () => {
    it('calls requestAdapter again for every device, so a consumed adapter is never reused', async () => {
      const gpu = new FakeGpu(CI_LIKE_ADAPTER);
      const first = await acquireDevice(asGpu(gpu), { needs: {} });
      expect(first.status).toBe('ok');
      expect(gpu.requestAdapterCalls).toHaveLength(1);

      // A driver reset takes the device away.
      gpu.devices[0].loseNow('unknown');
      await gpu.devices[0].lost;

      const second = await acquireDevice(asGpu(gpu), { needs: {} });
      expect(second.status).toBe('ok');
      expect(gpu.requestAdapterCalls).toHaveLength(2);
      expect(gpu.adapters[0]).not.toBe(gpu.adapters[1]);
      expect(gpu.adapters.every((adapter) => adapter.consumed)).toBe(true);
      expect(second.device).not.toBe(first.device);
    });

    it('would fail if it reused the first adapter: the fake rejects the second requestDevice', async () => {
      const gpu = new FakeGpu(CI_LIKE_ADAPTER);
      await acquireDevice(asGpu(gpu), {});
      const consumed = gpu.adapters[0];
      await expect(consumed.requestDevice()).rejects.toThrow('adapter is consumed');
    });

    it('also requests a fresh adapter after a deliberate destroy', async () => {
      const gpu = new FakeGpu(CI_LIKE_ADAPTER);
      const first = await acquireDevice(asGpu(gpu), {});
      first.device?.destroy();
      expect((await first.device?.lost)?.reason).toBe('destroyed');
      const second = await acquireDevice(asGpu(gpu), {});
      expect(second.status).toBe('ok');
      expect(gpu.requestAdapterCalls).toHaveLength(2);
    });
  });

  describe('failure statuses', () => {
    it('reports no-gpu for a missing or unusable gpu object', async () => {
      for (const gpu of [null, undefined, {}, { requestAdapter: 5 }]) {
        const result = await acquireDevice(gpu as unknown as GPU);
        expect(result.status).toBe('no-gpu');
        expect(result.device).toBeNull();
        expect(result.record.adapterLimits).toBeNull();
        expect(result.record.requestedLimits).toBeNull();
        expect(result.record.grantedLimits).toBeNull();
        expect(result.record.grantedFeatures).toBeNull();
      }
    });

    it('reports adapter-request-failed when requestAdapter rejects', async () => {
      const result = await acquireDevice(asGpu(new FakeGpu({ rejectRequestAdapter: true })));
      expect(result.status).toBe('adapter-request-failed');
      expect(result.device).toBeNull();
    });

    it('reports adapter-request-failed when requestAdapter throws synchronously', async () => {
      const gpu = {
        requestAdapter() {
          throw new Error('sync');
        },
      };
      expect((await acquireDevice(gpu as unknown as GPU)).status).toBe('adapter-request-failed');
    });

    it('reports no-adapter when requestAdapter resolves null', async () => {
      const result = await acquireDevice(asGpu(new FakeGpu({ noAdapter: true })));
      expect(result.status).toBe('no-adapter');
      expect(result.record.adapterLimits).toBeNull();
    });

    it('reports device-request-failed and keeps what was learned about the adapter', async () => {
      const gpu = new FakeGpu({ ...CI_LIKE_ADAPTER, rejectRequestDevice: true });
      const result = await acquireDevice(asGpu(gpu), { needs: { maxStorageBufferBindingSize: 268435456 } });
      expect(result.status).toBe('device-request-failed');
      expect(result.device).toBeNull();
      expect(result.record.adapterLimits?.maxBufferSize).toBe(4294967296);
      expect(result.record.requestedLimits).toEqual({ maxStorageBufferBindingSize: 268435456 });
      expect(result.record.grantedLimits).toBeNull();
      expect(result.record.grantedFeatures).toBeNull();
    });

    it('reports device-request-failed when requestDevice throws synchronously', async () => {
      const gpu = new FakeGpu({ ...CI_LIKE_ADAPTER, throwRequestDevice: true });
      expect((await acquireDevice(asGpu(gpu))).status).toBe('device-request-failed');
    });

    it('never carries a message from a failure', async () => {
      const result = await acquireDevice(asGpu(new FakeGpu({ ...CI_LIKE_ADAPTER, rejectRequestDevice: true })));
      expect(JSON.stringify(result)).not.toContain('rejected');
    });
  });
});

describe('deviceProviderFor', () => {
  it('acquires a fresh adapter and device on every call, as CompositeSession needs after a loss', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const seen: string[] = [];
    const provider = deviceProviderFor(asGpu(gpu), { needs: {} }, (result) => seen.push(result.status));
    const first = await provider();
    gpu.devices[0].loseNow('unknown');
    const second = await provider();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(gpu.requestAdapterCalls).toHaveLength(2);
    expect(seen).toEqual(['ok', 'ok']);
  });

  it('returns null when no device can be had, and reports why to the observer', async () => {
    const seen: string[] = [];
    const device = await deviceProviderFor(asGpu(new FakeGpu({ noAdapter: true })), {}, (r) => seen.push(r.status))();
    expect(device).toBeNull();
    expect(seen).toEqual(['no-adapter']);
  });

  it('still returns the device when the observer throws', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const device = await deviceProviderFor(asGpu(gpu), {}, () => {
      throw new Error('observer');
    })();
    expect(device).not.toBeNull();
  });

  it('works without an observer and without a gpu', async () => {
    expect(await deviceProviderFor(undefined)()).toBeNull();
  });
});
